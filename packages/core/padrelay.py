"""Relay the player's gamepads to a game through virtual Xbox-layout pads only it can see.

Some games read controllers straight from the kernel and number buttons and axes in the
order the kernel lists them, which differs between pads and drivers. A game written for one
layout then sees the others scrambled, and some of it (a pause button fixed to one number, a
d-pad read only as a hat) cannot be rebound. This presents every pad as the same thing: an
Xbox 360 pad as the Linux xpad driver reports it, built from each physical control's
position (south, east, west, north...), not its number.

    padrelay.py check            exit 0 and print JSON if relaying can work here
    padrelay.py describe         print JSON describing the physical pads
    padrelay.py run -- CMD ...   relay while running CMD; exits with CMD's status

How only the game sees them: `run` starts CMD in a private mount namespace (unshare -Urm)
in which each virtual pad's device node is mounted over a path the game reads, the physical
pad's own node where the game can reach it. Nothing outside that process tree changes. The
game must also find it among the first event nodes, which is why a low path is used: games
on OIS (libGDX's desktop controllers) only look that far, and a new device on a busy machine
is numbered from 256.

Standard library only: this runs on whatever Python the system has.
"""
import array, errno, fcntl, glob, json, os, re, select, signal, struct, subprocess, sys, time

EV_SYN, EV_KEY, EV_ABS = 0x00, 0x01, 0x03
SYN_REPORT = 0
KEY_MAX, ABS_MAX = 0x2ff, 0x3f

# ioctl numbers (x86_64 / generic Linux)
def _IOC(d, t, nr, size): return (d << 30) | (size << 16) | (ord(t) << 8) | nr
def EVIOCGNAME(n): return _IOC(2, 'E', 0x06, n)
def EVIOCGBIT(ev, n): return _IOC(2, 'E', 0x20 + ev, n)
def EVIOCGABS(a): return _IOC(2, 'E', 0x40 + a, 24)
UI_SET_EVBIT, UI_SET_KEYBIT, UI_SET_ABSBIT = 0x40045564, 0x40045565, 0x40045567
UI_DEV_CREATE, UI_DEV_DESTROY = 0x5501, 0x5502
EVENT = struct.Struct('llHHi')

VIRTUAL_PREFIX = 'Clarity relay: '

# ── The layout every pad is presented as (xpad's) ────────────────────────────
# Buttons in code order, so the game numbers them A0 B1 X2 Y3 LB4 RB5 BACK6 START7 GUIDE8
# L3 9 R3 10. xpad reports X as 0x133 and Y as 0x134, and that is the layout being copied.
V_BUTTONS = [('A', 0x130), ('B', 0x131), ('X', 0x133), ('Y', 0x134), ('LB', 0x136), ('RB', 0x137),
             ('BACK', 0x13a), ('START', 0x13b), ('GUIDE', 0x13c), ('L3', 0x13d), ('R3', 0x13e)]
V_AXES = [('LX', 0x00), ('LY', 0x01), ('LT', 0x02), ('RX', 0x03), ('RY', 0x04), ('RT', 0x05)]
V_HAT_X, V_HAT_Y = 0x10, 0x11

# ── Reading a physical pad by position ───────────────────────────────────────
# Most drivers follow the kernel's gamepad spec, where 0x133 is the north button and 0x134
# the west. xpad (and xone) report Xbox X/Y with those codes the other way round, physically
# west and north, so they are read swapped.
XBOX_DRIVERS = {'xpad', 'xone', 'xone-gip-gamepad'}
BUTTON_ROLE = {0x130: 'A', 0x131: 'B', 0x133: 'Y', 0x134: 'X', 0x136: 'LB', 0x137: 'RB',
               0x138: 'LT_BTN', 0x139: 'RT_BTN', 0x13a: 'BACK', 0x13b: 'START', 0x13c: 'GUIDE',
               0x13d: 'L3', 0x13e: 'R3', 0x220: 'DPAD_UP', 0x221: 'DPAD_DOWN',
               0x222: 'DPAD_LEFT', 0x223: 'DPAD_RIGHT'}
AXIS_ROLE = {0x00: 'LX', 0x01: 'LY', 0x02: 'LT', 0x03: 'RX', 0x04: 'RY', 0x05: 'RT',
             0x09: 'RT', 0x0a: 'LT', 0x10: 'HATX', 0x11: 'HATY'}   # 0x09/0x0a: GAS/BRAKE


def bits(fd, ev, maxcode):
    buf = array.array('B', [0] * (maxcode // 8 + 1))
    fcntl.ioctl(fd, EVIOCGBIT(ev, len(buf)), buf, True)
    return [c for c in range(maxcode + 1) if buf[c // 8] & (1 << (c % 8))]


def absinfo(fd, code):
    buf = array.array('i', [0] * 6)
    fcntl.ioctl(fd, EVIOCGABS(code), buf, True)
    return {'value': buf[0], 'min': buf[1], 'max': buf[2], 'fuzz': buf[3], 'flat': buf[4]}


def driver_of(path):
    n = os.path.basename(path)
    for rel in ('device/device/driver', 'device/driver'):
        try: return os.path.basename(os.readlink('/sys/class/input/%s/%s' % (n, rel)))
        except OSError: pass
    return ''


def event_number(path):
    m = re.search(r'event(\d+)$', path)
    return int(m.group(1)) if m else 1 << 30


def describe():
    pads, others = [], []
    for path in sorted(glob.glob('/dev/input/event*'), key=event_number):
        try: fd = os.open(path, os.O_RDONLY | os.O_NONBLOCK)
        except OSError: continue
        try:
            name = array.array('B', [0] * 256)
            fcntl.ioctl(fd, EVIOCGNAME(256), name, True)
            name = name.tobytes().split(b'\0', 1)[0].decode('utf-8', 'replace')
            keys, axes = bits(fd, EV_KEY, KEY_MAX), bits(fd, EV_ABS, ABS_MAX)
            info = {c: absinfo(fd, c) for c in axes}
        except OSError:
            os.close(fd); continue
        os.close(fd)
        is_pad = (0x130 in keys or 0x13b in keys) and 0x00 in axes and 0x01 in axes
        if not is_pad or name.startswith(VIRTUAL_PREFIX) or name.startswith('PROBE '):
            others.append({'path': path, 'name': name, 'joystick': bool(keys and axes)})
            continue
        drv = driver_of(path)
        role = dict(BUTTON_ROLE)
        if drv in XBOX_DRIVERS: role[0x133], role[0x134] = 'X', 'Y'
        btns = [c for c in keys if c >= 0x100]          # the order the game numbers them in
        pads.append({'path': path, 'name': name, 'driver': drv,
                     'buttons': [role.get(c, 'BTN_%x' % c) for c in btns], 'button_codes': btns,
                     'axes': [AXIS_ROLE.get(c, 'ABS_%x' % c) for c in axes if c not in (0x10, 0x11, 0x12, 0x13, 0x14, 0x15, 0x16, 0x17)],
                     'axis_codes': axes, 'absinfo': {str(c): v for c, v in info.items()},
                     'hat': 0x10 in axes and 0x11 in axes})
    return {'pads': pads, 'others': others}


def unshare_works():
    try: return subprocess.run(['unshare', '-Urm', 'true'], stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL, timeout=5).returncode == 0
    except Exception: return False


def check():
    d = describe()
    reasons = []
    if not d['pads']: reasons.append('no gamepad connected')
    if not os.access('/dev/uinput', os.W_OK): reasons.append('no write access to /dev/uinput')
    if not unshare_works(): reasons.append('user namespaces are not available')
    return {'ok': not reasons, 'reasons': reasons, 'pads': [{'path': p['path'], 'name': p['name'], 'driver': p['driver']} for p in d['pads']]}


# ── One relayed pad ───────────────────────────────────────────────────────────
class Relay:
    def __init__(self, pad, index=0):
        self.pad = pad
        self.vname = ('%s%d %s' % (VIRTUAL_PREFIX, index + 1, pad['name']))[:79]
        self.src = os.open(pad['path'], os.O_RDONLY | os.O_NONBLOCK)
        codes = pad['axis_codes']
        self.analog_triggers = (0x02 in codes and 0x05 in codes) or (0x09 in codes and 0x0a in codes)
        self.role = {c: r for c, r in zip(pad['button_codes'], pad['buttons'])}
        self.dpad = {'DPAD_UP': 0, 'DPAD_DOWN': 0, 'DPAD_LEFT': 0, 'DPAD_RIGHT': 0}
        self.out = os.open('/dev/uinput', os.O_WRONLY | os.O_NONBLOCK)
        fcntl.ioctl(self.out, UI_SET_EVBIT, EV_KEY)
        fcntl.ioctl(self.out, UI_SET_EVBIT, EV_ABS)
        for _, code in V_BUTTONS: fcntl.ioctl(self.out, UI_SET_KEYBIT, code)
        amin, amax, afuzz, aflat = [0] * 64, [0] * 64, [0] * 64, [0] * 64
        info = {int(k): v for k, v in pad['absinfo'].items()}
        src_of = {'LX': 0x00, 'LY': 0x01, 'RX': 0x03, 'RY': 0x04,
                  'LT': 0x02 if 0x02 in codes else 0x0a, 'RT': 0x05 if 0x05 in codes else 0x09}
        for role, code in V_AXES:
            fcntl.ioctl(self.out, UI_SET_ABSBIT, code)
            s = info.get(src_of[role])
            lo, hi = (s['min'], s['max']) if s else (0, 255)
            amin[code], amax[code] = lo, hi
            if s: afuzz[code], aflat[code] = s['fuzz'], s['flat']
        self.trigger_range = {'LT': (amin[0x02], amax[0x02]), 'RT': (amin[0x05], amax[0x05])}
        for code in (V_HAT_X, V_HAT_Y):
            fcntl.ioctl(self.out, UI_SET_ABSBIT, code)
            amin[code], amax[code] = -1, 1
        name = self.vname.encode()
        dev = struct.pack('80sHHHHI', name, 0x03, 0x045e, 0x028e, 0x0114, 0)
        for arr in (amax, amin, afuzz, aflat): dev += struct.pack('64i', *arr)
        os.write(self.out, dev)
        fcntl.ioctl(self.out, UI_DEV_CREATE)
        self.vpath = None
        # Start from the physical pad's resting state, so a trigger at rest reads as released.
        for role, code in V_AXES:
            s = info.get(src_of[role])
            self.emit(EV_ABS, code, s['value'] if s else (self.trigger_range[role][0] if role in ('LT', 'RT') else 0))
        self.emit(EV_SYN, SYN_REPORT, 0)

    def emit(self, t, c, v):
        os.write(self.out, EVENT.pack(0, 0, t, c, v))

    def find_node(self, timeout=5.0):
        want = self.vname
        end = time.time() + timeout
        while time.time() < end:
            for blk in open('/proc/bus/input/devices').read().split('\n\n'):
                if 'N: Name="%s"' % want in blk:
                    m = re.search(r'event(\d+)', blk)
                    if m and os.path.exists('/dev/input/event' + m.group(1)):
                        self.vpath = '/dev/input/event' + m.group(1)
                        return self.vpath
            time.sleep(0.05)
        return None

    def pump(self):
        try: data = os.read(self.src, EVENT.size * 64)
        except OSError as e:
            if e.errno in (errno.EAGAIN, errno.EINTR): return True
            return False   # unplugged: the virtual pad simply goes quiet
        for off in range(0, len(data) - EVENT.size + 1, EVENT.size):
            _, _, t, c, v = EVENT.unpack_from(data, off)
            if t == EV_SYN and c == SYN_REPORT:
                self.emit(EV_SYN, SYN_REPORT, 0)
            elif t == EV_KEY:
                role = self.role.get(c)
                if role in self.dpad:
                    self.dpad[role] = 1 if v else 0
                    self.emit(EV_ABS, V_HAT_Y, self.dpad['DPAD_DOWN'] - self.dpad['DPAD_UP'])
                    self.emit(EV_ABS, V_HAT_X, self.dpad['DPAD_RIGHT'] - self.dpad['DPAD_LEFT'])
                elif role in ('LT_BTN', 'RT_BTN'):
                    if not self.analog_triggers:   # digital-only triggers become full travel
                        which = role[:2]
                        lo, hi = self.trigger_range[which]
                        self.emit(EV_ABS, dict(V_AXES)[which], hi if v else lo)
                else:
                    code = dict(V_BUTTONS).get(role)
                    if code is not None: self.emit(EV_KEY, code, v)
            elif t == EV_ABS:
                role = AXIS_ROLE.get(c)
                if role == 'HATX': self.emit(EV_ABS, V_HAT_X, max(-1, min(1, v)))
                elif role == 'HATY': self.emit(EV_ABS, V_HAT_Y, max(-1, min(1, v)))
                elif role in dict(V_AXES):
                    if role in ('LT', 'RT') and c in (0x09, 0x0a) and (0x02 in self.pad['axis_codes'] or 0x05 in self.pad['axis_codes']):
                        continue
                    self.emit(EV_ABS, dict(V_AXES)[role], v)
        return True

    def close(self):
        try: fcntl.ioctl(self.out, UI_DEV_DESTROY)
        except OSError: pass
        for fd in (self.out, self.src):
            try: os.close(fd)
            except OSError: pass


def targets_for(relays, others):
    """Where each virtual pad goes in the game's namespace: over the physical pad's node when
    the game can reach it, otherwise over the highest low node that is nobody's controller."""
    taken, out = set(), []
    spare = [o['path'] for o in sorted(others, key=lambda o: -event_number(o['path']))
             if event_number(o['path']) < 32 and not o['joystick']]
    for r in relays:
        t = r.pad['path'] if event_number(r.pad['path']) < 32 else None
        while t is None and spare:
            cand = spare.pop(0)
            if cand not in taken: t = cand
        if t:
            taken.add(t)
            out.append((r.vpath, t))
    return out


def run(cmd):
    d = describe()
    relays = []
    for i, pad in enumerate(d['pads'][:4]):
        try:
            r = Relay(pad, i)
            if r.find_node(): relays.append(r)
            else: r.close()
        except OSError as e:
            print('padrelay: %s not relayed: %s' % (pad['name'], e), file=sys.stderr)
    pairs = targets_for(relays, d['others'])
    for (v, t), r in zip(pairs, relays):
        print('padrelay: %s (%s) -> %s, seen by the game at %s' % (r.pad['name'], r.pad['driver'] or '?', v, t), flush=True)
    # The mount needs root in the namespace, and the game must not run as that root: Java
    # takes its home folder from the user id, so as uid 0 The Way looked for its settings and
    # saves in /root, found none and could not write any. A second, nested user namespace maps
    # the player straight back to their own ids, keeping the mounts made just before.
    script = 'set -e\n' + ''.join('mount --bind "$%d" "$%d"\n' % (2 * i + 1, 2 * i + 2) for i in range(len(pairs)))
    script += 'shift %d\nexec unshare --user --map-user=%d --map-group=%d -- "$@"\n' % (2 * len(pairs), os.getuid(), os.getgid())
    argv = ['unshare', '-Urm', 'sh', '-c', script, 'padrelay'] + [p for pair in pairs for p in pair] + list(cmd)
    child = subprocess.Popen(argv)

    def stop(sig, _):
        try: child.send_signal(sig)
        except Exception: pass
    for s in (signal.SIGTERM, signal.SIGINT, signal.SIGHUP): signal.signal(s, stop)

    fds = {r.src: r for r in relays}
    try:
        while child.poll() is None:
            if not fds:
                time.sleep(0.2); continue
            try: ready, _, _ = select.select(list(fds), [], [], 0.2)
            except InterruptedError: continue
            for fd in ready:
                if not fds[fd].pump():
                    fds.pop(fd)
    finally:
        for r in relays: r.close()
    return child.returncode


def main():
    a = sys.argv[1:]
    if a[:1] == ['check']:
        r = check(); print(json.dumps(r)); return 0 if r['ok'] else 1
    if a[:1] == ['describe']:
        print(json.dumps(describe())); return 0
    if a[:1] == ['run'] and '--' in a:
        return run(a[a.index('--') + 1:])
    print(__doc__, file=sys.stderr); return 2


if __name__ == '__main__':
    sys.exit(main())
