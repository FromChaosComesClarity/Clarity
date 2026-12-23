/*
 * borplayer: a small SDL2 window for the AnyBOR core, so OpenBOR games need no emulator frontend.
 *
 *   borplayer --core <anybor_libretro.so> --save-dir <dir> [options] <game.pak>
 *
 * Portions adapted from FartsBOR's standalone/main.c (BSD-3-Clause, see LICENSE-FartsBOR.txt).
 * The core is loaded at run time and not linked.
 *
 * Choosing the engine: AnyBOR picks one of its hundreds from the game itself. An engine that
 * cannot run the game stops on an error screen, sometimes only at the first key press inside a
 * level, and there is no way on from there. So the player starts over with the next likely engine
 * and remembers, beside the saves, which ones failed. Contra: Locked 'N' Loaded (2013) is the case
 * it was written for: AnyBOR picks 6391, and only 3373 to 3846 play it (40 engines tried).
 * An engine that has been played on for ten minutes is never left: each keeps its own saves.
 * --engine "v3.0 3741" fixes the choice and turns all of that off.
 */
#include <dlfcn.h>
#include <sys/stat.h>
#include <unistd.h>
#include <stdarg.h>
#include <stdbool.h>
#include <stdint.h>
#include <stdio.h>
#include <stdlib.h>
#include <string.h>
#include <SDL.h>
#include "libretro.h"

#define PORTS 4
#define MAX_OPTS 256

static struct {
    void *so;
    void (*set_environment)(retro_environment_t);
    void (*set_video_refresh)(retro_video_refresh_t);
    void (*set_audio_sample)(retro_audio_sample_t);
    void (*set_audio_sample_batch)(retro_audio_sample_batch_t);
    void (*set_input_poll)(retro_input_poll_t);
    void (*set_input_state)(retro_input_state_t);
    void (*init)(void);
    void (*deinit)(void);
    void (*get_system_av_info)(struct retro_system_av_info *);
    bool (*load_game)(const struct retro_game_info *);
    void (*unload_game)(void);
    void (*run)(void);
} core;

static struct { char *key, *def, *value; } opts[MAX_OPTS];
static const char *engine;              /* fixed by the user, or NULL */
static char trying[64];                 /* fixed by us: the remembered one, or a fallback */
static char engine_key[64];             /* the option that holds that engine */
static int list_engines, failed, proven;
static char bad[512];                   /* engines that stopped on this game, one per line */
static char running[64];                /* what the core says it is running */
static unsigned frame;
#define PROVEN (10 * 60 * 60)           /* ten minutes of frames */
static const char *const fallbacks[] = { "v3.0 3741", "v3.0 4153", "v3.0 6391", "v3.0 3400", "v4.0 7533", NULL };
static int nopts;
static const char *want_key[32], *want_val[32];
static int nwant, list_options, verbose;
static char save_dir[4096], system_dir[4096];

static SDL_Window *window;
static SDL_Renderer *renderer;
static SDL_Texture *texture;
static int tex_w, tex_h, fullscreen, quit;
static float aspect;
static SDL_AudioDeviceID audio_dev;
static double fps = 60.0;
static SDL_GameController *pads[PORTS];
static uint16_t keys;

/* --script: "300:start 306: 900:shot" presses buttons at given frames without a screen, for tests */
static const char *script;
static const char *shot_prefix = "shot";
static uint16_t script_buttons;
static const uint32_t *last_px;
static unsigned last_w, last_h;
static size_t last_pitch;

static void RETRO_CALLCONV log_cb(enum retro_log_level level, const char *fmt, ...)
{
    va_list ap;
    /* The core logs exactly this when it gives up and draws its error screen. */
    if (level == RETRO_LOG_ERROR && !strcmp(fmt, "[OpenBOR] %s\n")) failed = 1;
    if (level < RETRO_LOG_INFO && !verbose) return;
    va_start(ap, fmt); vfprintf(stderr, fmt, ap); va_end(ap);
}

static bool RETRO_CALLCONV rumble_cb(unsigned port, enum retro_rumble_effect effect, uint16_t strength)
{
    static uint16_t strong[PORTS], weak[PORTS];
    if (port >= PORTS || !pads[port]) return false;
    if (effect == RETRO_RUMBLE_STRONG) strong[port] = strength; else weak[port] = strength;
    return SDL_GameControllerRumble(pads[port], strong[port], weak[port], 5000) == 0;
}

static void add_opt(const char *key, const char *def)
{
    int i;
    if (nopts == MAX_OPTS) return;
    opts[nopts].key = strdup(key);
    opts[nopts].def = strdup(def ? def : "");
    opts[nopts].value = opts[nopts].def;
    for (i = 0; i < nwant; i++) if (!strcmp(want_key[i], key)) opts[nopts].value = strdup(want_val[i]);
    nopts++;
}

static void set_geometry(const struct retro_game_geometry *g)
{
    aspect = g->aspect_ratio > 0 ? g->aspect_ratio : (float)g->base_width / (float)g->base_height;
}

static bool RETRO_CALLCONV environment_cb(unsigned cmd, void *data)
{
    int i;
    switch (cmd) {
    case RETRO_ENVIRONMENT_GET_LOG_INTERFACE: ((struct retro_log_callback *)data)->log = log_cb; return true;
    case RETRO_ENVIRONMENT_GET_CAN_DUPE: *(bool *)data = true; return true;
    case RETRO_ENVIRONMENT_SET_PIXEL_FORMAT: return *(enum retro_pixel_format *)data == RETRO_PIXEL_FORMAT_XRGB8888;
    case RETRO_ENVIRONMENT_GET_SAVE_DIRECTORY: *(const char **)data = save_dir; return true;
    case RETRO_ENVIRONMENT_GET_SYSTEM_DIRECTORY: *(const char **)data = system_dir; return true;
    case RETRO_ENVIRONMENT_GET_CORE_OPTIONS_VERSION: *(unsigned *)data = 2; return true;
    case RETRO_ENVIRONMENT_SET_CORE_OPTIONS_V2_INTL:
        data = ((struct retro_core_options_v2_intl *)data)->us; /* fall through */
    case RETRO_ENVIRONMENT_SET_CORE_OPTIONS_V2: {
        struct retro_core_option_v2_definition *d = ((struct retro_core_options_v2 *)data)->definitions;
        nopts = 0;
        for (; d && d->key; d++) {
            add_opt(d->key, d->default_value);
            for (i = 0; !strncmp(d->key, "anybor_engine_", 14) && i < RETRO_NUM_CORE_OPTION_VALUES_MAX && d->values[i].value; i++) {
                if (list_engines && strcmp(d->values[i].value, "None")) printf("%s\n", d->values[i].value);
                if (*trying && !strcmp(d->values[i].value, trying)) {
                    snprintf(engine_key, sizeof engine_key, "%s", d->key);
                    opts[nopts - 1].value = trying;
                }
            }
            if (list_options) {
                printf("%s = %s  # %s:", d->key, d->default_value, d->desc);
                for (i = 0; i < RETRO_NUM_CORE_OPTION_VALUES_MAX && d->values[i].value; i++) printf(" %s", d->values[i].value);
                printf("\n");
            }
        }
        if (*engine_key) for (i = 0; i < nopts; i++) if (!strcmp(opts[i].key, "anybor_engine")) opts[i].value = "Off";
        return true;
    }
    case RETRO_ENVIRONMENT_GET_VARIABLE: {
        struct retro_variable *v = data;
        v->value = NULL;
        for (i = 0; i < nopts; i++) if (!strcmp(opts[i].key, v->key)) { v->value = opts[i].value; return true; }
        return false;
    }
    case RETRO_ENVIRONMENT_GET_VARIABLE_UPDATE: *(bool *)data = false; return true;
    case RETRO_ENVIRONMENT_GET_RUMBLE_INTERFACE: ((struct retro_rumble_interface *)data)->set_rumble_state = rumble_cb; return true;
    case RETRO_ENVIRONMENT_GET_INPUT_BITMASKS: return true;
    case RETRO_ENVIRONMENT_GET_MESSAGE_INTERFACE_VERSION: *(unsigned *)data = 1; return true;
    case RETRO_ENVIRONMENT_SET_MESSAGE_EXT: {
        const char *m = ((struct retro_message_ext *)data)->msg;
        if (!strncmp(m, "AnyBOR v", 8)) snprintf(running, sizeof running, "%.*s", (int)strcspn(m + 7, "(") - 1, m + 7);
        fprintf(stderr, "[message] %s\n", m);
        return true;
    }
    case RETRO_ENVIRONMENT_SET_MESSAGE: fprintf(stderr, "[message] %s\n", ((struct retro_message *)data)->msg); return true;
    case RETRO_ENVIRONMENT_SET_SYSTEM_AV_INFO: {
        struct retro_system_av_info *av = data;
        if (av->timing.fps > 0) fps = av->timing.fps;
        set_geometry(&av->geometry);
        return true;
    }
    case RETRO_ENVIRONMENT_SET_GEOMETRY: set_geometry(data); return true;
    case RETRO_ENVIRONMENT_SHUTDOWN: quit = 1; return true;
    case RETRO_ENVIRONMENT_SET_INPUT_DESCRIPTORS:
    case RETRO_ENVIRONMENT_SET_CONTROLLER_INFO:
    case RETRO_ENVIRONMENT_SET_SUPPORT_NO_GAME: return true;
    default:
        if (verbose) fprintf(stderr, "[env] %u not handled\n", cmd & 0xffff);
        return false;
    }
}

static void present(void)
{
    SDL_Rect r;
    int w, h;
    if (!renderer || !texture) return;
    SDL_GetRendererOutputSize(renderer, &w, &h);
    r.h = h; r.w = (int)(h * aspect + .5f);
    if (r.w > w) { r.w = w; r.h = (int)(w / aspect + .5f); }
    r.x = (w - r.w) / 2; r.y = (h - r.h) / 2;
    SDL_SetRenderDrawColor(renderer, 0, 0, 0, 255);
    SDL_RenderClear(renderer);
    SDL_RenderCopy(renderer, texture, NULL, &r);
    SDL_RenderPresent(renderer);
}

static void RETRO_CALLCONV video_cb(const void *data, unsigned w, unsigned h, size_t pitch)
{
    if (data) { last_px = data; last_w = w; last_h = h; last_pitch = pitch; }
    if (!renderer) return;
    if (data) {
        if (!texture || (int)w != tex_w || (int)h != tex_h) {
            if (texture) SDL_DestroyTexture(texture);
            texture = SDL_CreateTexture(renderer, SDL_PIXELFORMAT_RGB888, SDL_TEXTUREACCESS_STREAMING, (int)w, (int)h);
            tex_w = (int)w; tex_h = (int)h;
        }
        SDL_UpdateTexture(texture, NULL, data, (int)pitch);
    }
    present();
}

static size_t RETRO_CALLCONV audio_batch_cb(const int16_t *data, size_t n)
{
    if (audio_dev) SDL_QueueAudio(audio_dev, data, (Uint32)(n * 4));
    return n;
}
static void RETRO_CALLCONV audio_cb(int16_t l, int16_t r) { int16_t s[2] = { l, r }; audio_batch_cb(s, 1); }
static void RETRO_CALLCONV input_poll_cb(void) {}

static int key_id(SDL_Keycode k)
{
    switch (k) {
    case SDLK_UP: return RETRO_DEVICE_ID_JOYPAD_UP;
    case SDLK_DOWN: return RETRO_DEVICE_ID_JOYPAD_DOWN;
    case SDLK_LEFT: return RETRO_DEVICE_ID_JOYPAD_LEFT;
    case SDLK_RIGHT: return RETRO_DEVICE_ID_JOYPAD_RIGHT;
    case SDLK_a: return RETRO_DEVICE_ID_JOYPAD_Y;       /* attack */
    case SDLK_s: return RETRO_DEVICE_ID_JOYPAD_X;       /* attack 2 */
    case SDLK_z: return RETRO_DEVICE_ID_JOYPAD_L;       /* attack 3 */
    case SDLK_x: return RETRO_DEVICE_ID_JOYPAD_R;       /* attack 4 */
    case SDLK_d: return RETRO_DEVICE_ID_JOYPAD_B;       /* jump */
    case SDLK_f: return RETRO_DEVICE_ID_JOYPAD_A;       /* special */
    case SDLK_RETURN: return RETRO_DEVICE_ID_JOYPAD_START;
    case SDLK_ESCAPE: return RETRO_DEVICE_ID_JOYPAD_SELECT;
    default: return -1;
    }
}

static int pad_button(SDL_GameController *c, unsigned id)
{
    static const int map[16] = {
        SDL_CONTROLLER_BUTTON_A, SDL_CONTROLLER_BUTTON_X, SDL_CONTROLLER_BUTTON_BACK, SDL_CONTROLLER_BUTTON_START,
        SDL_CONTROLLER_BUTTON_DPAD_UP, SDL_CONTROLLER_BUTTON_DPAD_DOWN, SDL_CONTROLLER_BUTTON_DPAD_LEFT, SDL_CONTROLLER_BUTTON_DPAD_RIGHT,
        SDL_CONTROLLER_BUTTON_B, SDL_CONTROLLER_BUTTON_Y, SDL_CONTROLLER_BUTTON_LEFTSHOULDER, SDL_CONTROLLER_BUTTON_RIGHTSHOULDER,
        -1, -1, SDL_CONTROLLER_BUTTON_LEFTSTICK, SDL_CONTROLLER_BUTTON_RIGHTSTICK };
    if (id == RETRO_DEVICE_ID_JOYPAD_L2) return SDL_GameControllerGetAxis(c, SDL_CONTROLLER_AXIS_TRIGGERLEFT) > 16000;
    if (id == RETRO_DEVICE_ID_JOYPAD_R2) return SDL_GameControllerGetAxis(c, SDL_CONTROLLER_AXIS_TRIGGERRIGHT) > 16000;
    return SDL_GameControllerGetButton(c, (SDL_GameControllerButton)map[id]);
}

static int16_t RETRO_CALLCONV input_state_cb(unsigned port, unsigned device, unsigned index, unsigned id)
{
    SDL_GameController *c = port < PORTS ? pads[port] : NULL;
    unsigned i;
    int m = port == 0 ? keys | script_buttons : 0;
    if (device == RETRO_DEVICE_JOYPAD) {
        if (id == RETRO_DEVICE_ID_JOYPAD_MASK) {
            if (c) for (i = 0; i < 16; i++) if (pad_button(c, i)) m |= 1 << i;
            return (int16_t)m;
        }
        return id < 16 && ((m >> id & 1) || (c && pad_button(c, id)));
    }
    if (device == RETRO_DEVICE_ANALOG && index == RETRO_DEVICE_INDEX_ANALOG_LEFT && c)
        return SDL_GameControllerGetAxis(c, id == RETRO_DEVICE_ID_ANALOG_X ? SDL_CONTROLLER_AXIS_LEFTX : SDL_CONTROLLER_AXIS_LEFTY);
    return 0;
}

static void pad_added(int index)
{
    int i;
    SDL_GameController *c;
    if (!SDL_IsGameController(index)) return;
    for (i = 0; i < PORTS; i++)
        if (pads[i] && SDL_JoystickInstanceID(SDL_GameControllerGetJoystick(pads[i])) == SDL_JoystickGetDeviceInstanceID(index)) return;
    for (i = 0; i < PORTS && pads[i]; i++) {}
    if (i < PORTS && (c = SDL_GameControllerOpen(index))) pads[i] = c;
}
/* Only the pad that left is dropped: the others keep their player. */
static void pad_removed(SDL_JoystickID which)
{
    int i;
    for (i = 0; i < PORTS; i++)
        if (pads[i] && SDL_JoystickInstanceID(SDL_GameControllerGetJoystick(pads[i])) == which) { SDL_GameControllerClose(pads[i]); pads[i] = NULL; }
}

static void handle_events(void)
{
    SDL_Event e;
    int id;
    while (SDL_PollEvent(&e)) switch (e.type) {
    case SDL_QUIT: quit = 1; break;
    case SDL_KEYDOWN: case SDL_KEYUP:
        if (e.type == SDL_KEYDOWN && !e.key.repeat && (e.key.keysym.sym == SDLK_F11 || (e.key.keysym.sym == SDLK_RETURN && (e.key.keysym.mod & KMOD_ALT)))) {
            fullscreen = !fullscreen;
            SDL_SetWindowFullscreen(window, fullscreen ? SDL_WINDOW_FULLSCREEN_DESKTOP : 0);
            SDL_ShowCursor(fullscreen ? SDL_DISABLE : SDL_ENABLE);
        } else if ((id = key_id(e.key.keysym.sym)) >= 0) {
            if (e.type == SDL_KEYDOWN) keys |= (uint16_t)(1 << id); else keys &= (uint16_t)~(1 << id);
        }
        break;
    case SDL_WINDOWEVENT: if (e.window.event == SDL_WINDOWEVENT_FOCUS_LOST) keys = 0; break;
    case SDL_CONTROLLERDEVICEADDED: pad_added(e.cdevice.which); break;
    case SDL_CONTROLLERDEVICEREMOVED: pad_removed(e.cdevice.which); break;
    }
}

static void save_shot(void)
{
    char name[4200];
    SDL_Surface *s;
    if (!last_px) { fprintf(stderr, "[shot] %u: nothing drawn yet\n", frame); return; }
    s = SDL_CreateRGBSurfaceWithFormatFrom((void *)last_px, (int)last_w, (int)last_h, 32, (int)last_pitch, SDL_PIXELFORMAT_RGB888);
    snprintf(name, sizeof name, "%s-%05u.bmp", shot_prefix, frame);
    SDL_SaveBMP(s, name); SDL_FreeSurface(s);
}

static void run_script(void)
{
    static const char *const names[16] = { "jump", "attack", "select", "start", "up", "down", "left", "right", "special", "attack2", "attack3", "attack4", "l2", "r2", "l3", "r3" };
    char act[128];
    unsigned at; int used, i;
    while (script && *script && sscanf(script, " %u:%n", &at, &used) == 1) {
        if (at > frame) return;
        script += used;
        i = (int)strcspn(script, " "); snprintf(act, sizeof act, "%.*s", i, script); script += i;
        if (!strcmp(act, "shot")) { save_shot(); continue; }
        script_buttons = 0;
        for (char *t = strtok(act, "+"); t; t = strtok(NULL, "+"))
            for (i = 0; i < 16; i++) if (!strcmp(t, names[i])) script_buttons |= (uint16_t)(1 << i);
    }
    if (script && !script[strspn(script, " ")]) quit = 1;
}

/* What is known about this very file: its size and date go with it, so a new version of the game
 * is looked at afresh. Lines: the stamp, then "use <engine>", "proven", "bad <engine>". */
static void notes_path(char *out, size_t n) { snprintf(out, n, "%s/borplayer-engine.txt", save_dir); }
static void pak_stamp(const char *pak, char *out, size_t n)
{
    struct stat st = { 0 };
    stat(pak, &st);
    snprintf(out, n, "%lld %lld\n", (long long)st.st_size, (long long)st.st_mtime);
}
static int is_bad(const char *e)
{
    char line[80];
    snprintf(line, sizeof line, "%s\n", e);
    return strstr(bad, line) != NULL;
}
static void read_notes(const char *pak)
{
    char file[4200], stamp[64], line[128];
    FILE *f;
    notes_path(file, sizeof file); pak_stamp(pak, stamp, sizeof stamp);
    if (!(f = fopen(file, "r"))) return;
    if (fgets(line, sizeof line, f) && !strcmp(line, stamp)) while (fgets(line, sizeof line, f)) {
        if (!strncmp(line, "bad ", 4)) strncat(bad, line + 4, sizeof bad - strlen(bad) - 1);
        else if (!strncmp(line, "proven", 6)) proven = 1;
        else if (!strncmp(line, "use ", 4)) snprintf(trying, sizeof trying, "%.*s", (int)strcspn(line + 4, "\n"), line + 4);
    }
    fclose(f);
}
static void write_notes(const char *pak, const char *use)
{
    char file[4200], stamp[64], *b, *save;
    FILE *f;
    notes_path(file, sizeof file); pak_stamp(pak, stamp, sizeof stamp);
    if (!(f = fopen(file, "w"))) return;
    fprintf(f, "%suse %s\n%s", stamp, use, proven ? "proven\n" : "");
    for (b = strtok_r(bad, "\n", &save); b; b = strtok_r(NULL, "\n", &save)) fprintf(f, "bad %s\n", b);
    fclose(f);
}

/* Start over in a fresh process: an engine that stopped half way cannot be trusted to unload. */
static void next_engine(char **argv, const char *pak)
{
    int i;
    if (!*running) return;                  /* no engine was chosen: the file itself is at fault */
    if (!is_bad(running)) { strncat(bad, running, sizeof bad - strlen(bad) - 1); strncat(bad, "\n", sizeof bad - strlen(bad) - 1); }
    for (i = 0; fallbacks[i] && is_bad(fallbacks[i]); i++) {}
    if (!fallbacks[i]) return;              /* nothing left: leave the error on screen */
    fprintf(stderr, "[borplayer] %s could not run the game, trying %s\n", running, fallbacks[i]);
    write_notes(pak, fallbacks[i]);
    SDL_Quit();
    execv("/proc/self/exe", argv);
}

static int load_core(const char *path)
{
    core.so = dlopen(path, RTLD_NOW | RTLD_LOCAL);
    if (!core.so) { fprintf(stderr, "core: %s\n", dlerror()); return 0; }
#define S(n) if (!(*(void **)&core.n = dlsym(core.so, "retro_" #n))) { fprintf(stderr, "core: no retro_" #n "\n"); return 0; }
    S(set_environment) S(set_video_refresh) S(set_audio_sample) S(set_audio_sample_batch) S(set_input_poll) S(set_input_state)
    S(init) S(deinit) S(get_system_av_info) S(load_game) S(unload_game) S(run)
#undef S
    return 1;
}

int main(int argc, char **argv)
{
    const char *corefile = NULL, *pak = NULL, *title = "OpenBOR";
    struct retro_game_info game = { 0 };
    struct retro_system_av_info av;
    Uint64 freq, next, now;
    int i, rate, rc = 0;

    for (i = 1; i < argc; i++) {
        if (!strcmp(argv[i], "--fullscreen")) fullscreen = 1;
        else if (!strcmp(argv[i], "--list-options")) list_options = 1;
        else if (!strcmp(argv[i], "--list-engines")) list_engines = 1;
        else if (!strcmp(argv[i], "--verbose")) verbose = 1;
        else if (argv[i][0] != '-') pak = argv[i];
        else if (i + 1 == argc) { fprintf(stderr, "%s needs a value\n", argv[i]); return 2; }
        else if (!strcmp(argv[i], "--core")) corefile = argv[++i];
        else if (!strcmp(argv[i], "--save-dir")) snprintf(save_dir, sizeof save_dir, "%s", argv[++i]);
        else if (!strcmp(argv[i], "--system-dir")) snprintf(system_dir, sizeof system_dir, "%s", argv[++i]);
        else if (!strcmp(argv[i], "--engine")) engine = argv[++i];
        else if (!strcmp(argv[i], "--title")) title = argv[++i];
        else if (!strcmp(argv[i], "--script")) script = argv[++i];
        else if (!strcmp(argv[i], "--shots")) shot_prefix = argv[++i];
        else if (!strcmp(argv[i], "--option") && nwant < 32) {
            char *eq = strchr(argv[++i], '=');
            if (!eq) { fprintf(stderr, "--option wants key=value\n"); return 2; }
            *eq = 0; want_key[nwant] = argv[i]; want_val[nwant++] = eq + 1;
        } else { fprintf(stderr, "unknown option %s\n", argv[i]); return 2; }
    }
    if (!corefile || (!list_options && !list_engines && (!pak || !*save_dir))) { fprintf(stderr, "usage: borplayer --core <so> --save-dir <dir> [--fullscreen] [--option key=value] <game.pak>\n"); return 2; }
    if (!*system_dir) strcpy(system_dir, save_dir);
    if (!load_core(corefile)) return 1;
    if (engine) snprintf(trying, sizeof trying, "%s", engine);
    else if (pak) read_notes(pak);
    core.set_environment(environment_cb);
    if (list_options || list_engines) return 0;
    if (*trying && !*engine_key) {
        fprintf(stderr, "no engine called %s\n", trying);
        if (engine) return 2;
        *trying = 0;
    }

    SDL_SetHint(SDL_HINT_APP_NAME, "openbor");
    setenv("SDL_VIDEO_WAYLAND_WMCLASS", "openbor", 0);
    setenv("SDL_VIDEO_X11_WMCLASS", "openbor", 0);
    if (SDL_Init(script ? SDL_INIT_EVENTS : SDL_INIT_VIDEO | SDL_INIT_AUDIO | SDL_INIT_GAMECONTROLLER)) { fprintf(stderr, "SDL: %s\n", SDL_GetError()); return 1; }
    core.set_video_refresh(video_cb); core.set_audio_sample(audio_cb); core.set_audio_sample_batch(audio_batch_cb);
    core.set_input_poll(input_poll_cb); core.set_input_state(input_state_cb);
    if (!script) {
        window = SDL_CreateWindow(title, SDL_WINDOWPOS_CENTERED, SDL_WINDOWPOS_CENTERED, 960, 720, SDL_WINDOW_RESIZABLE | SDL_WINDOW_ALLOW_HIGHDPI | (fullscreen ? SDL_WINDOW_FULLSCREEN_DESKTOP : 0));
        renderer = window ? SDL_CreateRenderer(window, -1, 0) : NULL;
        if (!renderer) { fprintf(stderr, "window: %s\n", SDL_GetError()); SDL_Quit(); return 1; }
        SDL_ShowCursor(fullscreen ? SDL_DISABLE : SDL_ENABLE);
        SDL_SetRenderDrawColor(renderer, 0, 0, 0, 255); SDL_RenderClear(renderer); SDL_RenderPresent(renderer);
    }
    core.init();
    game.path = pak;
    if (!core.load_game(&game)) { fprintf(stderr, "could not load %s\n", pak); core.deinit(); SDL_Quit(); return 1; }
    core.get_system_av_info(&av);
    if (av.timing.fps > 0) fps = av.timing.fps;
    set_geometry(&av.geometry);
    rate = av.timing.sample_rate > 0 ? (int)(av.timing.sample_rate + .5) : 44100;
    if (!script) {
        SDL_AudioSpec want = { 0 };
        want.freq = rate; want.format = AUDIO_S16SYS; want.channels = 2; want.samples = 512;
        audio_dev = SDL_OpenAudioDevice(NULL, 0, &want, NULL, 0);
        if (audio_dev) SDL_PauseAudioDevice(audio_dev, 0); else fprintf(stderr, "no audio: %s\n", SDL_GetError());
    }
    freq = SDL_GetPerformanceFrequency(); next = SDL_GetPerformanceCounter();
    while (!quit) {
        handle_events();
        if (script) run_script();
        core.run(); frame++;
        if (failed && !engine && !proven) { failed = 0; next_engine(argv, pak); }
        if (frame == PROVEN && *running && !failed && !engine && !proven) { proven = 1; write_notes(pak, running); }
        if (script) continue;
        next += (Uint64)(freq / fps); now = SDL_GetPerformanceCounter();
        if (now < next) SDL_Delay((Uint32)((next - now) * 1000 / freq));
        else if (now - next > freq / 4) next = now;
        while (audio_dev && SDL_GetQueuedAudioSize(audio_dev) > (Uint32)(rate / 10 * 4) && !quit) SDL_Delay(1);
    }
    core.unload_game(); core.deinit();
    SDL_Quit();
    return rc;
}
