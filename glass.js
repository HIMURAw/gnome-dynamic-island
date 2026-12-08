import Clutter from 'gi://Clutter';
import GLib from 'gi://GLib';
import GObject from 'gi://GObject';
import Mtk from 'gi://Mtk';
import Shell from 'gi://Shell';
import St from 'gi://St';

import * as Main from 'resource:///org/gnome/shell/ui/main.js';
import {getPointerWatcher} from 'resource:///org/gnome/shell/ui/pointerWatcher.js';

import {currentPalette} from './theme.js';

const BLUR_RADIUS = 18;
// What is behind a glass is captured again when it changes: a window under it redrew (its
// 'damaged' signal), moved, opened or closed, or the workspace changed; each glass captures only
// its own area (plus PAD for the blur and the lens). At most every REFRESH ms, every BUSY ms while
// a glass morphs (holdSnapshots), and anything else that redraws the screen (another extension's
// chrome) at most every FALLBACK ms.
// Until 2026-12-05 every extension painted both whole screens (3840x1200 px and more) on its own
// clock: the desktop hitched several times a second and the picture behind the glass jumped
// (the glass effect looked broken and the background stuttered). The first fix captured on any
// redraw of the screen; then the island's own animation frames counted as changes and it captured
// 20 times a second while it morphed: p90 frames 30-75 ms (2026-12-06, end-to-end test).
const REFRESH = 33;
const BUSY = 600;
const FALLBACK = 1000;
const PAD = 64;
// After a capture the glasses redraw for a frame or two: not a change behind them (ms).
const QUIET = 45;

// Blur is the costly part; with it off every glass is a plain dark surface.
// Set before building any glass (the extension rebuilds when it changes).
let blurEnabled = true;

export function setBlurEnabled(enabled) {
    blurEnabled = enabled;
}

// GJS turns whole numbers into int GValues, which float uniforms ignore.
const asFloat = v => (Number.isInteger(v) ? v + 1e-4 : v);
// Corners cut at 45 degrees, this many px, so the glass reads almost as a hexagon;
// the frame runs along the cut too.
const CHAMFER = 7;
// Round themes (cam, the Cam Panel look): true rounded corners at the caller's radius, a brighter
// frost and a little more blur.
const ROUND_BLUR = 1.3;
// Not the full 1.0 of the web page: over the bright dusk horizon white text needs a darker frost.
const ROUND_BRIGHTNESS = 0.8;
const isRound = () => Boolean(currentPalette().round);

const MASK_SHADER = `
uniform sampler2D tex;
uniform float width;
uniform float height;
uniform float radius;
uniform float tex_w;
uniform float tex_h;
uniform float frame_width;
uniform float frame_r;
uniform float frame_g;
uniform float frame_b;
uniform float frame_a;
uniform float rounded;
uniform float attach;
uniform float flare;
uniform float along;
uniform float drop_room;
uniform float bulge;      // px the body's free edge swells (+) or lags (-) at its middle (jelly)
uniform float belly;      // px the free edge's ends curl in at rest: a long pill's edge is gently curved, not flat
uniform float flip;       // 1: the drop rises from the bottom edge (the dock) instead
uniform float box_h;

float sdf(vec2 p, vec2 half_size, float r) {
    vec2 q = abs(p) - half_size + r;
    return length(max(q, 0.0)) + min(max(q.x, q.y), 0.0) - r;
}

// ios theme, attached glass: the shape hangs from the top edge of the screen like a drop (after
// the web sketch of 2026-11-27). A rounded box hanging from the edge, joined to it by an
// exponential smooth union, smooth everywhere with no kinks; beside the body the box's distance is
// divided by along, which stretches the fillet sideways only. flare is the union's k (px); the
// actor is 3.5 * k * along wider on each side than the body.
float shape(vec2 p, vec2 half_size, float r) {
    if (attach < 0.5)
        return sdf(p, half_size, r);
    p.y = flip > 0.5 ? -p.y : p.y;
    float room = drop_room > 0.0 ? drop_room : 3.5 * flare * along;
    float bx = half_size.x - room;
    float h = half_size.y * 2.0;
    float x = abs(p.x);
    float y = p.y + (box_h > 0.0 ? box_h : h) * 0.5;
    float rr = min(r, min(bx, h));
    float a = sdf(vec2(x, y - (h - 400.0) * 0.5), vec2(bx, (h + 400.0) * 0.5), rr);
    a = a > 0.0 ? a / along : a;
    // Jelly: the middle of the free edge runs ahead of or behind the rest while it moves.
    float bw = clamp(x / max(bx, 1.0), 0.0, 1.0);
    a -= bulge * (1.0 - bw * bw) * smoothstep(0.0, 1.0, y / max(h, 1.0));
    a += belly * bw * bw * smoothstep(0.0, 1.0, y / max(h, 1.0));
    float b = y + 0.5;
    float sm = -flare * log(exp(-a / flare) + exp(-b / flare));
    return max(sm, 0.5 - y);
}

void main(void) {
    vec2 uv = cogl_tex_coord_in[0].xy;
    vec4 color = texture2D(tex, uv);
    // The offscreen texture is a little larger than the actor (its paint box, rounded out):
    // place the shape by the texture's real size, centred, not stretched over it.
    vec2 tex_size = vec2(tex_w, tex_h);
    vec2 half_size = vec2(width, height) * 0.5;
    // A rectangle with its corners cut at 45 degrees (radius = the cut), like a stretched hexagon.
    vec2 p = abs(uv * tex_size - tex_size * 0.5);
    vec2 d = p - half_size;
    float box = length(max(d, 0.0)) + min(max(d.x, d.y), 0.0);
    float cut = (p.x + p.y - (half_size.x + half_size.y - radius)) * 0.70710678;
    float dist = max(box, cut);
    // Round themes: a rounded rectangle instead.
    if (rounded > 0.5)
        dist = shape(uv * tex_size - tex_size * 0.5, half_size, radius);
    float outer = clamp(0.5 - dist, 0.0, 1.0);
    // The frame is drawn here, along the same rounded edge as the cut, so it follows the
    // corners too (a CSS border is clipped away there by this very mask).
    float inner = frame_width > 0.0 ? clamp(0.5 - (dist + frame_width), 0.0, 1.0) : outer;
    vec4 frame = vec4(frame_r, frame_g, frame_b, 1.0) * frame_a;
    vec4 over = frame + color * (1.0 - frame_a);
    cogl_color_out = color * inner + over * (outer - inner);
}`;

// Cuts an actor to a rectangle with chamfered corners (rounded ones in a round theme),
// antialiased edges.
export const RoundedMask = GObject.registerClass(
class RoundedMask extends Clutter.ShaderEffect {
    _init() {
        super._init();
        this.set_shader_source(MASK_SHADER);
        this._round = false;
        this.set_uniform_value('rounded', asFloat(0));
        this.set_uniform_value('attach', asFloat(0));
        this.set_uniform_value('flare', asFloat(0));
        this.set_uniform_value('along', asFloat(1));
        this.set_uniform_value('drop_room', asFloat(0));
        this.set_uniform_value('box_h', asFloat(0));
        this.set_uniform_value('flip', asFloat(0));
        this.set_uniform_value('bulge', asFloat(0));
        this._flare = 0;
        this._along = 1;
    }

    // ios theme: hang from the top edge with `flare` px of fillet (0: a free shape).
    setAttach(k, along = 1, room = 0) {
        if (k === this._flare && along === this._along && room === this._room)
            return;
        this._flare = k;
        this._along = along;
        this._room = room;
        this.set_uniform_value('attach', asFloat(k > 0 ? 1 : 0));
        this.set_uniform_value('flare', asFloat(k));
        this.set_uniform_value('along', asFloat(along));
        this.set_uniform_value('drop_room', asFloat(room));
    }

    setGeometry(width, height, radius, boxH = height) {
        if (width === this._w && height === this._h && radius === this._r && boxH === this._bh)
            return;
        this._w = width;
        this._h = height;
        this._r = radius;
        this._bh = boxH;
        this.set_uniform_value('width', asFloat(width));
        this.set_uniform_value('height', asFloat(height));
        this.set_uniform_value('radius', asFloat(radius));
        this.set_uniform_value('box_h', asFloat(boxH));
    }

    vfunc_paint_target(node, paintContext) {
        // In device pixels; the shape is in logical ones (fractional scaling: 1.67).
        const [ok, dw, dh] = this.get_target_size();
        const scale = this.actor?.get_resource_scale?.() || 1;
        const tw = dw / scale;
        const th = dh / scale;
        if (ok && (tw !== this._tw || th !== this._th)) {
            this._tw = tw;
            this._th = th;
            this.set_uniform_value('tex_w', asFloat(tw));
            this.set_uniform_value('tex_h', asFloat(th));
        }
        // Checked on every paint: a theme switch restyles (and so repaints) every actor.
        const round = isRound();
        if (round !== this._round) {
            this._round = round;
            this.set_uniform_value('rounded', asFloat(round ? 1 : 0));
        }
        super.vfunc_paint_target(node, paintContext);
    }

    // A frame along the rounded edge: [r, g, b, a] 0..1 and its width in px; width 0 for none.
    setFrame(rgba, width) {
        const key = `${rgba}|${width}`;
        if (key === this._frame)
            return;
        this._frame = key;
        this.set_uniform_value('frame_width', asFloat(width));
        ['frame_r', 'frame_g', 'frame_b', 'frame_a'].forEach((name, i) =>
            this.set_uniform_value(name, asFloat(rgba[i])));
    }
});

// ---------- Liquid Glass (the ios theme) ----------
//
// Apple's Liquid Glass bends light instead of scattering it: through a convex rim the
// scene behind is pulled in from further inside, so it stretches and brightens along
// the edge, while the middle stays flat clear glass. One pass over the already blurred
// backdrop (Apple does it in one filter too, glassBackground): only the rim band does
// the refraction maths, the middle is a plain read; no extra textures, nothing per frame
// unless the glass itself repaints. Based on Apple's own description of Liquid Glass
// (WWDC25, "Meet Liquid Glass").
const LENS_SHADER = `
uniform sampler2D tex;
uniform float width;
uniform float height;
uniform float radius;
uniform float tex_w;
uniform float tex_h;
uniform float bezel;      // px: how far in from the edge the glass is curved
uniform float thickness;  // px: how far a ray travels inside it (bigger glass, thicker)
uniform float lens;       // 0..1: materialize; 0 = flat (no bending, no rim)
uniform float dispersion; // fraction of the offset the red/blue channels differ by
uniform float saturation;
uniform float dim_top;    // the dimming layer clear glass needs, top..bottom (0..1)
uniform float dim_bottom;
uniform float adaptive;   // 1: the dimming follows how bright the scene is; 0: fixed (a glass with its own tone)
uniform float rim;        // specular rim strength
uniform float light_x;    // light direction in the plane (unit vector)
uniform float light_y;
uniform float curve;      // how steeply the rim slopes (more = stronger bending)
uniform float frost;      // 0..1 towards a dark grey frost (the tinted end of iOS's setting)
uniform float attach;     // 1: hangs from the top edge (see shape())
uniform float flare;      // the drop's smooth-union k (px)
uniform float along;      // how far the fillet runs along the edge (1 = round)
uniform float drop_room;  // px the actor is wider than the body on each side
uniform float bulge;      // px the body's free edge swells (+) or lags (-) at its middle (jelly)
uniform float belly;      // px the free edge's ends curl in at rest: a long pill's edge is gently curved, not flat
uniform float flip;       // 1: the drop rises from the bottom edge (the dock) instead
uniform float box_h;      // the actor's height: a morphing shape may be smaller than its actor
uniform float glow;       // 0..1: the rim lights up in glow_r/g/b (charging, low battery, shutter)
uniform float edge_blur;  // 0..1: the curved rim frosts over (the island under the pointer)
uniform float sheen;      // 0..1: iOS-style reflections on the rim (glints, inner light, lower band)
uniform float rim_only;   // 1: the sharp rim layer: only the bezel band, fading out inwards (Glass._rim)
uniform float spill;      // 0..1: how much the rim's light takes the colour of what is behind
uniform float press;      // 0..1: light spreading from where the glass was pressed
uniform float press_x;    // that point, px from the actor's centre
uniform float press_y;
uniform float press_r;    // how far it has spread (px)
uniform float glow_r;
uniform float glow_g;
uniform float glow_b;

float sdf(vec2 p, vec2 half_size, float r) {
    vec2 q = abs(p) - half_size + r;
    return length(max(q, 0.0)) + min(max(q.x, q.y), 0.0) - r;
}

// ios theme, attached glass: the shape hangs from the top edge of the screen like a drop (after
// the web sketch of 2026-11-27). A rounded box hanging from the edge, joined to it by an
// exponential smooth union, smooth everywhere with no kinks; beside the body the box's distance is
// divided by along, which stretches the fillet sideways only. flare is the union's k (px); the
// actor is 3.5 * k * along wider on each side than the body.
float shape(vec2 p, vec2 half_size, float r) {
    if (attach < 0.5)
        return sdf(p, half_size, r);
    p.y = flip > 0.5 ? -p.y : p.y;
    float room = drop_room > 0.0 ? drop_room : 3.5 * flare * along;
    float bx = half_size.x - room;
    float h = half_size.y * 2.0;
    float x = abs(p.x);
    float y = p.y + (box_h > 0.0 ? box_h : h) * 0.5;
    float rr = min(r, min(bx, h));
    float a = sdf(vec2(x, y - (h - 400.0) * 0.5), vec2(bx, (h + 400.0) * 0.5), rr);
    a = a > 0.0 ? a / along : a;
    // Jelly: the middle of the free edge runs ahead of or behind the rest while it moves.
    float bw = clamp(x / max(bx, 1.0), 0.0, 1.0);
    a -= bulge * (1.0 - bw * bw) * smoothstep(0.0, 1.0, y / max(h, 1.0));
    a += belly * bw * bw * smoothstep(0.0, 1.0, y / max(h, 1.0));
    float b = y + 0.5;
    float sm = -flare * log(exp(-a / flare) + exp(-b / flare));
    return max(sm, 0.5 - y);
}

vec3 grab(vec2 p, vec2 tex_size) {
    return texture2D(tex, clamp((p + tex_size * 0.5) / tex_size, 0.0, 1.0)).rgb;
}

void main(void) {
    vec2 uv = cogl_tex_coord_in[0].xy;
    vec2 tex_size = vec2(tex_w, tex_h);
    vec2 half_size = vec2(width, height) * 0.5;
    vec2 p = uv * tex_size - tex_size * 0.5;
    float d = shape(p, half_size, radius);
    // Outside the shape the mask cuts everything away: do no work there (while the island
    // morphs its actor is much bigger than its shape).
    if (d > 1.5) {
        cogl_color_out = vec4(0.0);
        return;
    }
    float depth = -d;                       // px inside the edge
    // The rim layer draws only its band; inside it the frosted glass below shows.
    if (rim_only > 0.5 && depth >= bezel) {
        cogl_color_out = vec4(0.0);
        return;
    }
    vec3 color = texture2D(tex, uv).rgb;

    if (lens > 0.0 && depth < bezel && depth > -1.0) {
        // Light from colourful content nearby spills onto the rim (Apple: "light from colorful
        // content nearby can subtly spill onto its surface"): the highlights take the hue of
        // what is behind, at the same brightness. Five fixed texels, only in the rim band.
        vec3 amb = (texture2D(tex, vec2(0.5, 0.5)).rgb + texture2D(tex, vec2(0.08, 0.5)).rgb +
                    texture2D(tex, vec2(0.92, 0.5)).rgb + texture2D(tex, vec2(0.5, 0.08)).rgb +
                    texture2D(tex, vec2(0.5, 0.92)).rgb) / 5.0;
        float amb_l = dot(amb, vec3(0.2126, 0.7152, 0.0722));
        vec3 tint = mix(vec3(1.0), clamp(amb / max(amb_l, 0.04), 0.0, 1.8), spill);
        // Outward normal of the outline (the SDF's gradient).
        vec2 e = vec2(0.5, 0.0);
        vec2 n = normalize(vec2(shape(p + e.xy, half_size, radius) - shape(p - e.xy, half_size, radius),
                                shape(p + e.yx, half_size, radius) - shape(p - e.yx, half_size, radius)) + 1e-6);
        // Convex profile, t = 0 at the edge, 1 where the flat part starts; its slope tilts the
        // surface normal outward near the edge. A circle, y = sqrt(1 - (1-t)^2): a squircle
        // ((1 - (1-t)^4)^(1/4)) keeps all the bending in the last few px, a circle spreads it
        // over the rim the way Apple's does.
        float t = clamp(depth / bezel, 0.02, 1.0);
        float u = 1.0 - t;
        float slope = u / sqrt(max(1.0 - u * u, 1e-4));
        vec3 normal = normalize(vec3(n * min(slope, 6.0) * curve, 1.0));
        // Snell, air to glass (1.0 / 1.5), looking straight down: the ray bends inward.
        vec3 ray = refract(vec3(0.0, 0.0, -1.0), normal, 0.6667);
        vec2 offset = ray.xy / max(-ray.z, 0.2) * thickness * lens;
        // The sharp rim layer: at the very edge the bend pulled the picture from hundreds of px
        // away (streaks, colour fringes); iOS's edge magnifies, it does not smear.
        if (rim_only > 0.5) {
            float len = length(offset);
            float cap = bezel * 0.9;
            offset *= len > cap ? cap / len : 1.0;
        }
        vec3 bent = vec3(grab(p + offset * (1.0 + dispersion), tex_size).r,
                         grab(p + offset, tex_size).g,
                         grab(p + offset * (1.0 - dispersion), tex_size).b);
        // Under the pointer the curved rim frosts over: a few more taps around the bent point,
        // strongest at the very edge (only in the rim band, so the cost stays small).
        if (edge_blur > 0.0) {
            float r = 3.0 + 7.0 * edge_blur;
            vec3 soft = bent;
            soft += grab(p + offset + vec2(r, 0.0), tex_size);
            soft += grab(p + offset - vec2(r, 0.0), tex_size);
            soft += grab(p + offset + vec2(0.0, r), tex_size);
            soft += grab(p + offset - vec2(0.0, r), tex_size);
            soft += grab(p + offset + vec2(r, r) * 0.7, tex_size);
            soft += grab(p + offset - vec2(r, r) * 0.7, tex_size);
            bent = mix(bent, soft / 7.0, edge_blur * (0.35 + 0.65 * u));
        }
        // Ease into the flat middle so there is no seam where the bezel ends.
        color = mix(bent, color, smoothstep(0.75, 1.0, t));

        // Specular rim: a thin bright line on the edge, strongest where the edge faces the
        // light, a weaker one on the opposite side (Apple draws two, at opposite angles),
        // plus a soft Fresnel glow over the curved band.
        vec2 light = vec2(light_x, light_y);
        float facing = max(dot(n, light), 0.0);
        float back = max(dot(n, -light), 0.0) * 0.7;
        float line = 1.0 - smoothstep(0.0, 1.6, depth);
        float fresnel = pow(u, 3.0) * 0.18;
        color += tint * (rim * lens * (line * (0.35 + facing * 0.9 + back) + fresnel * (0.4 + facing)));
        // Sheen (iOS 27): a wider bright edge, sharp glints where the edge faces the light (top
        // left) and its opposite (bottom right), a soft light along the inside of the rim, and
        // the light gathered in the lower edge, so the glass reads even over a dark wallpaper.
        if (sheen > 0.0) {
            float edge = 1.0 - smoothstep(0.0, 3.2, depth);
            float inner = exp(-max(depth, 0.0) / 7.0);
            float glint = pow(facing, 5.0) + 0.6 * pow(max(dot(n, -light), 0.0), 5.0);
            float lower = pow(max(flip > 0.5 ? -n.y : n.y, 0.0), 2.0) * exp(-max(depth, 0.0) / 5.0);
            color += tint * (sheen * lens * (edge * (0.18 + 0.75 * glint) + inner * 0.10 + lower * 0.22));
        }
        color += vec3(glow_r, glow_g, glow_b) * glow * (line * 1.6 + u * u * 0.5);
        // The press light reaches the rim too, brightest on the edge nearest to it.
        if (press > 0.0) {
            vec2 to = p - vec2(press_x, press_y);
            float near = exp(-dot(to, to) / max(press_r * press_r * 2.5, 1.0));
            color += vec3(press * near * line * 0.9);
        }
    }
    // Press light (iOS: the glass lights up from under the finger and the light spreads out).
    if (press > 0.0 && lens > 0.0) {
        vec2 to = p - vec2(press_x, press_y);
        color += vec3(press * 0.16 * exp(-dot(to, to) / max(press_r * press_r, 1.0)));
    }

    // Vibrancy: more saturation around the luma, like the glass gathers colour.
    float luma = dot(color, vec3(0.2126, 0.7152, 0.0722));
    color = mix(vec3(luma), color, saturation);
    // The dimming layer (top to bottom), so white text stays readable on clear glass. Like
    // Apple's luma tracking it follows what is behind: five fixed texels give the scene's
    // brightness (same for every pixel, so it costs a few cached reads, no CPU and no
    // extra pass); bright scenes get more dimming, dark ones less.
    float adapt = 1.0;
    if (adaptive > 0.5) {
        float avg = 0.0;
        avg += dot(texture2D(tex, vec2(0.5, 0.5)).rgb, vec3(0.2126, 0.7152, 0.0722));
        avg += dot(texture2D(tex, vec2(0.25, 0.3)).rgb, vec3(0.2126, 0.7152, 0.0722));
        avg += dot(texture2D(tex, vec2(0.75, 0.3)).rgb, vec3(0.2126, 0.7152, 0.0722));
        avg += dot(texture2D(tex, vec2(0.25, 0.7)).rgb, vec3(0.2126, 0.7152, 0.0722));
        avg += dot(texture2D(tex, vec2(0.75, 0.7)).rgb, vec3(0.2126, 0.7152, 0.0722));
        adapt = mix(0.55, 1.7, smoothstep(0.08, 0.7, avg / 5.0));
    }
    float dim = clamp(mix(dim_top, dim_bottom, clamp(uv.y, 0.0, 1.0)) * adapt, 0.0, 0.85);
    color *= 1.0 - dim;
    // The sharp rim layer: the bezel bends the clear scene (iOS: the edge refracts what is
    // behind sharply, the middle is frosted), and hands over to the frosted glass inwards.
    float a = 1.0;
    if (rim_only > 0.5) {
        a = 1.0 - smoothstep(0.3, 0.95, clamp(depth / max(bezel, 1.0), 0.0, 1.0));
        color = mix(color, vec3(0.11, 0.11, 0.13), frost * 0.5);
    } else {
        color = mix(color, vec3(0.11, 0.11, 0.13), frost);
    }
    cogl_color_out = vec4(clamp(color, 0.0, 1.0) * a, a) * cogl_color_in.a;
}`;

// Where the light comes from, as the direction an edge must face to catch it: top left,
// like Apple's main highlight.
// The rim layer's blur (px): just enough to soften subpixel text.
const SHARP_BLUR = 3;

const LIGHT = [-0.6, -0.8];

// The shadow a drop casts (ios; Apple: "shadows help elements feel grounded", and as glass grows
// "it casts deeper, richer shadows"). Drawn by a sibling below the glass, a little bigger than it,
// from the glass's own distance field (the same shape() as the mask), so it follows every morph by
// uniforms alone. Its box only ever grows, like the rim layer's: no texture is reallocated per
// frame.
const SHADOW_SHADER = `
uniform sampler2D tex;
uniform float width;
uniform float height;
uniform float radius;
uniform float attach;
uniform float flare;
uniform float along;
uniform float drop_room;
uniform float bulge;
uniform float belly;
uniform float flip;
uniform float box_h;
uniform float tex_w;
uniform float tex_h;
uniform float cx;         // the glass's centre from this actor's centre (px)
uniform float cy;
uniform float drop;       // px the shadow falls below the glass
uniform float sigma;      // px, its softness
uniform float strength;   // 0..1, its darkness right at the edge
${MASK_SHADER.slice(MASK_SHADER.indexOf('float sdf('), MASK_SHADER.indexOf('void main'))}
void main(void) {
    vec2 uv = cogl_tex_coord_in[0].xy;
    vec2 tex_size = vec2(tex_w, tex_h);
    vec2 p = uv * tex_size - tex_size * 0.5 - vec2(cx, cy + drop);
    vec2 hs = vec2(width, height) * 0.5;
    // Only around the lower part of the body: a drop hangs from the screen's edge, and along
    // the edge (its fillets, the wings) a shadow would read as a dark seam.
    float yt = (flip > 0.5 ? -p.y : p.y) + (box_h > 0.0 ? box_h : height) * 0.5;
    float low = smoothstep(height * 0.35, height * 0.85, yt);
    if (low <= 0.0) {
        cogl_color_out = vec4(0.0);
        return;
    }
    float d = shape(p, hs, radius);
    if (d > 4.0 * sigma + 8.0 * along) {
        cogl_color_out = vec4(0.0);
        return;
    }
    // The shape's distance is stretched beside a drop's body (its fillets run along): divide
    // by its slope for the true distance, or the shadow spreads hundreds of px sideways.
    if (d > 0.0) {
        vec2 e = vec2(1.0, 0.0);
        vec2 g = vec2(shape(p + e.xy, hs, radius) - shape(p - e.xy, hs, radius),
                      shape(p + e.yx, hs, radius) - shape(p - e.yx, hs, radius)) * 0.5;
        d /= max(length(g), 0.05);
    }
    // Under the glass nothing shows (it paints its own picture over this); outside, a soft
    // gaussian falloff from the edge.
    float a = low * (d <= 0.0 ? strength : strength * exp(-d * d / (2.0 * sigma * sigma)));
    cogl_color_out = vec4(0.0, 0.0, 0.0, a) * cogl_color_in.a;
}`;

// How far the shadow can reach past the glass (px): its box is this much bigger on each side.
const SHADOW_ROOM = 64;

const ShadowEffect = GObject.registerClass(
class ShadowEffect extends Clutter.ShaderEffect {
    _init() {
        super._init();
        this.set_shader_source(SHADOW_SHADER);
        this._values = {};
    }

    set(values) {
        for (const [name, v] of Object.entries(values)) {
            if (this._values[name] === v)
                continue;
            this._values[name] = v;
            this.set_uniform_value(name, asFloat(v));
        }
    }

    vfunc_paint_target(node, paintContext) {
        const [ok, dw, dh] = this.get_target_size();
        const scale = this.actor?.get_resource_scale?.() || 1;
        if (ok)
            this.set({tex_w: dw / scale, tex_h: dh / scale});
        super.vfunc_paint_target(node, paintContext);
    }
});

const GlassShadow = GObject.registerClass(
class GlassShadow extends St.Widget {
    _init() {
        super._init({style: 'background-color: black;', reactive: false, visible: false});
        this.placed = false;
        this.shade = new ShadowEffect();
        this.shade.set({attach: 0, flare: 0, along: 1, drop_room: 0, bulge: 0, flip: 0, box_h: 0,
            width: 1, height: 1, radius: 0, cx: 0, cy: 0, drop: 0, sigma: 8, strength: 0});
        this.add_effect(this.shade);
    }

    // Allocated by its glass (the parent's layout does not know it): the glass box plus room,
    // grown only, centred on the glass.
    place(box) {
        const w = box.get_width();
        const h = box.get_height();
        const [cw, ch] = this._cap = [
            Math.max(this._cap?.[0] ?? 0, Math.ceil(w) + 2 * SHADOW_ROOM),
            Math.max(this._cap?.[1] ?? 0, Math.ceil(h) + 2 * SHADOW_ROOM),
        ];
        const x1 = Math.floor(box.x1 + w / 2 - cw / 2);
        const y1 = Math.floor(box.y1 + h / 2 - ch / 2);
        this.allocate(new Clutter.ActorBox({x1, y1, x2: x1 + cw, y2: y1 + ch}));
        this.shade.set({cx: box.x1 + w / 2 - (x1 + cw / 2), cy: box.y1 + h / 2 - (y1 + ch / 2)});
    }
});

export const LiquidLens = GObject.registerClass(
class LiquidLens extends Clutter.ShaderEffect {
    _init() {
        super._init();
        this.set_shader_source(LENS_SHADER);
        this._values = {};
        // Tuned on a test scene beside Apple's Siri panel (2026-11-27, variant B).
        this.depth = 2.0; // thickness per px of bezel
        this.bezelMax = 40;
        this.set({lens: 1, spill: 0.4, rim_only: 0, sheen: 0, flip: 0, bulge: 0, press: 0, press_x: 0, press_y: 0, press_r: 1, box_h: 0, adaptive: 1, drop_room: 0, edge_blur: 0, glow: 0, glow_r: 1, glow_g: 1, glow_b: 1, attach: 0, flare: 0, along: 1, frost: 0.15, curve: 1.0, dispersion: 0.04, saturation: 1.35, dim_top: 0.32, dim_bottom: 0.08,
            rim: 0.7, light_x: LIGHT[0], light_y: LIGHT[1]});
    }

    // Only changed values go to the GPU; uniforms are sticky.
    set(values) {
        for (const [name, v] of Object.entries(values)) {
            if (this._values[name] === v)
                continue;
            this._values[name] = v;
            this.set_uniform_value(name, asFloat(v));
        }
    }

    // A bigger glass is a thicker one: wider curved rim, longer path, more bending
    // (Apple: "more pronounced lensing" as glass grows).
    setGeometry(width, height, radius, boxH = height) {
        const side = Math.min(width, height);
        const bezel = Math.max(6, Math.min(this.bezelMax, side * 0.3, radius > 0 ? radius * 1.2 : side));
        this.set({width, height, radius, bezel, thickness: bezel * this.depth, box_h: boxH});
    }

    vfunc_paint_target(node, paintContext) {
        const [ok, dw, dh] = this.get_target_size();
        const scale = this.actor?.get_resource_scale?.() || 1;
        if (ok)
            this.set({tex_w: dw / scale, tex_h: dh / scale});
        super.vfunc_paint_target(node, paintContext);
    }
});

const isLiquid = () => Boolean(currentPalette().liquid);

// How much wider than its body a drop's actor is on each side (where the fillet runs out).
export function dropRoom({k, along, alongMax}) {
    return Math.ceil(3.5 * k * (alongMax ?? along));
}

// The frame colour comes from the stylesheet, so states (hover, editing, playing) can change it:
//   -glass-frame-color: rgba(...);  -glass-frame-width: 1px;
function themeFrame(actor) {
    const node = actor.get_theme_node();
    const [ok, c] = node.lookup_color('-glass-frame-color', false);
    if (!ok)
        return [[0, 0, 0, 0], 0];
    const ch = k => (typeof c[`get_${k}`] === 'function' ? c[`get_${k}`]() : c[k] / 255);
    const [hasWidth, width] = node.lookup_length('-glass-frame-width', false);
    return [[ch('red'), ch('green'), ch('blue'), ch('alpha')], hasWidth ? width : 1];
}

// ---------- The scene behind the glasses, as one shared snapshot ----------
//
// Every glass used to hold a live Clutter.Clone of what is behind it and a custom
// effect suppressed the clone's repaints to save re-blurring. Clearing the dirty
// flag made the compositor now and then paint the clone unmasked for one frame:
// with a video wallpaper that showed as a purple flash around the island (seen in
// a screen recording, 2026-10-13). Now one snapshot of the scene (a finished frame, the
// cursor left out) is taken for all glasses at most every REFRESH ms and each
// backdrop just shows and blurs that texture: between snapshots nothing behind a
// glass changes, and a finished frame cannot be caught mid-paint.
const snapshot = {at: 0, due: 0, idle: 0, startup: 0, paintId: 0, rects: [], windows: new Map(), shellIds: [], clients: new Set()};

// Extra actors (the island's strip, the dock) blanked out of the snapshot on top of
// every glass itself, so a glass never sees its own extension in what is "behind".
export const snapshotExclude = new Set();

function takeSnapshot() {
    // Not before the session has drawn its first frame: painting the stage to a
    // texture during start-up left the whole desktop unpainted on some logins
    // (a black screen after login, 2026-10-14).
    if (Main.layoutManager._startingUp)
        return;
    snapshot.at = GLib.get_monotonic_time() / 1000;
    // The glasses and their extension's surfaces are blanked for the capture and
    // restored in the same tick - inside one try, each actor on its own, so a
    // disposed actor can never leave the rest invisible.
    const blanked = [];
    try {
        // A Set: an excluded surface can also be a glass's parent. Visited twice, it was
        // blanked twice and the second restore put back the first blank, leaving it
        // painted invisible for good (side islands open but unseen, 2026-10-27).
        const actors = new Set([...snapshotExclude, ...[...snapshot.clients].map(b => b.get_parent())]);
        for (const actor of actors) {
            try {
                // The paint-only override, not .opacity: setting opacity cancels a running
                // opacity animation, so every snapshot cut the side islands' and the dock's
                // fades short (windows vanished instead of fading out, 2026-10-26).
                if (actor && actor.opacity !== 0 && actor.get_opacity_override() !== 0) {
                    blanked.push([actor, actor.get_opacity_override()]);
                    actor.set_opacity_override(0);
                }
            } catch {
                // a disposed actor: skip it
            }
        }
        // One capture per glass (its backdrops share it): the glass's box on screen, padded.
        const [, sh] = global.stage.get_size();
        const groups = new Map();
        for (const backdrop of snapshot.clients) {
            const glass = backdrop.get_parent();
            if (!backdrop.mapped || !glass)
                continue;
            if (!groups.has(glass))
                groups.set(glass, []);
            groups.get(glass).push(backdrop);
        }
        const rects = [];
        for (const [glass, backdrops] of groups) {
            let [gx, gy] = glass.get_transformed_position();
            let [gw, gh] = glass.get_transformed_size();
            // As big as the glass has ever been (its rim layer's size): opening grows the box and
            // would otherwise need a new capture right as the morph starts. Centred across; down
            // and up its full height (the island grows down from the top, the dock up from the
            // bottom; the stage cuts off the side that is off screen).
            const cap = glass._rimCap;
            if (cap && (cap[0] > gw || cap[1] > gh)) {
                const cw = Math.max(cap[0], gw);
                const ch = Math.max(cap[1], gh);
                gx -= (cw - gw) / 2;
                gy -= ch - gh;
                [gw, gh] = [cw, 2 * ch - gh];
            }
            // Cut to the screen the glass is on: an area on no screen (the dock sunk below the
            // edge, between two screens of different heights) cannot be painted (0x0 texture).
            const monitors = Main.layoutManager.monitors;
            const cx = gx + gw / 2;
            const cy = Math.min(Math.max(gy + gh / 2, 0), sh - 1);
            const m = monitors.find(mon => cx >= mon.x && cx < mon.x + mon.width &&
                cy >= mon.y && cy < mon.y + mon.height) ?? Main.layoutManager.primaryMonitor;
            if (!m)
                continue;
            const x = Math.max(m.x, Math.floor(gx - PAD));
            const y = Math.max(m.y, Math.floor(gy - PAD));
            const width = Math.min(m.x + m.width, Math.ceil(gx + gw + PAD)) - x;
            const height = Math.min(m.y + m.height, Math.ceil(gy + gh + PAD)) - y;
            // Written this way round so a glass not placed yet (NaN position) is skipped too.
            if (!(width >= 1 && height >= 1))
                continue;
            const rect = new Mtk.Rectangle({x, y, width, height});
            const scale = global.display.get_monitor_scale(m.index) || 1;
            let content;
            try {
                content = global.stage.paint_to_content(rect, scale, null, Clutter.PaintFlag.NO_CURSORS);
            } catch (e) {
                console.warn('Dynamic Island: snapshot of one glass failed', e.message);
                continue;
            }
            const area = {x, y, width, height};
            rects.push(area);
            for (const backdrop of backdrops)
                backdrop.setSnapshot(content, area);
        }
        snapshot.rects = rects;
        // The glasses redraw with the new picture: those frames are ours, not a change behind
        // them (counting one frame was not enough: with two screens and the rim layer the update
        // came as several paints and the captures fed themselves at 35 fps on an idle desktop).
        // Shared by every extension with this glass (island, dock): each one's redraw is not a
        // change for the others either, or they set each other off without end.
        globalThis.__liquidGlassQuietUntil = GLib.get_monotonic_time() / 1000 + QUIET;
    } catch (e) {
        console.error('Dynamic Island: snapshot failed', e);
    } finally {
        for (const [actor, override] of blanked) {
            try {
                actor.set_opacity_override(override);
            } catch {
                // disposed while blanked: nothing to restore
            }
        }
    }
}

// A capture as soon as the interval allows (coalesced; a sooner request shortens a later one).
function scheduleSnapshot(interval = REFRESH) {
    if (snapshot.startup)
        return;
    const min = snapshot.held ? Math.max(interval, BUSY) : interval;
    const at = snapshot.at + min;
    if (snapshot.due) {
        if (at >= snapshot.dueAt)
            return;
        GLib.source_remove(snapshot.due);
    }
    snapshot.dueAt = at;
    const wait = Math.max(0, Math.round(at - GLib.get_monotonic_time() / 1000));
    snapshot.due = GLib.timeout_add(GLib.PRIORITY_DEFAULT, wait, () => {
        snapshot.due = 0;
        if ([...snapshot.clients].some(c => c.mapped))
            takeSnapshot();
        return GLib.SOURCE_REMOVE;
    });
}

function underGlass(actor) {
    if (!snapshot.rects.length)
        return true;
    const [x, y] = actor.get_transformed_position();
    const [w, h] = actor.get_transformed_size();
    return snapshot.rects.some(r => r.x < x + w && r.x + r.width > x && r.y < y + h && r.y + r.height > y);
}

function watchWindow(actor) {
    if (!actor || snapshot.windows.has(actor))
        return;
    const near = () => {
        if (underGlass(actor))
            scheduleSnapshot();
    };
    const ids = [
        actor.connect('damaged', near),
        actor.connect('notify::allocation', () => scheduleSnapshot()),
        actor.connect('effects-completed', () => scheduleSnapshot()),
        actor.connect('destroy', () => {
            snapshot.windows.delete(actor);
            scheduleSnapshot();
        }),
    ];
    snapshot.windows.set(actor, ids);
}

function watchScene() {
    if (snapshot.shellIds.length)
        return;
    global.get_window_actors().forEach(watchWindow);
    const later = () => {
        scheduleSnapshot();
        // and once more when a switch or a map animation is over
        GLib.timeout_add(GLib.PRIORITY_DEFAULT, 400, () => {
            if (snapshot.paintId)
                scheduleSnapshot();
            return GLib.SOURCE_REMOVE;
        });
    };
    snapshot.shellIds = [
        [global.display, global.display.connect('window-created', (_d, win) => {
            const actor = win.get_compositor_private();
            if (actor)
                watchWindow(actor);
            later();
        })],
        [global.workspace_manager, global.workspace_manager.connect('active-workspace-changed', later)],
        [global.display, global.display.connect('restacked', () => scheduleSnapshot())],
        [Main.layoutManager, Main.layoutManager.connect('monitors-changed', later)],
    ];
}

function unwatchScene() {
    for (const [actor, ids] of snapshot.windows)
        ids.forEach(id => actor.disconnect(id));
    snapshot.windows.clear();
    for (const [obj, id] of snapshot.shellIds)
        obj.disconnect(id);
    snapshot.shellIds = [];
}

// Anything else redrawn on a screen under a glass (another extension's chrome, the wallpaper):
// rarely, as a catch-all. The glasses' own animation frames come here too.
function onStagePainted(_stage, view) {
    // While a glass morphs its own frames are most of what is drawn; it captures when it is done.
    if (snapshot.held || GLib.get_monotonic_time() / 1000 < (globalThis.__liquidGlassQuietUntil ?? 0))
        return;
    let layout = null;
    try {
        layout = view?.get_layout?.();
    } catch {
        layout = null;
    }
    if (layout && snapshot.rects.length && !snapshot.rects.some(r =>
        r.x < layout.x + layout.width && r.x + r.width > layout.x &&
        r.y < layout.y + layout.height && r.y + r.height > layout.y))
        return;
    scheduleSnapshot(FALLBACK);
}

function stopSnapshots() {
    for (const id of [snapshot.due, snapshot.idle])
        if (id)
            GLib.source_remove(id);
    snapshot.due = snapshot.idle = 0;
    if (snapshot.paintId) {
        global.stage.disconnect(snapshot.paintId);
        snapshot.paintId = 0;
    }
    unwatchScene();
    if (snapshot.startup) {
        Main.layoutManager.disconnect(snapshot.startup);
        snapshot.startup = 0;
    }
    snapshot.rects = [];
    for (const backdrop of snapshot.clients)
        backdrop.setSnapshot(null); // free the textures while every glass is off screen
}

function syncSnapshots() {
    if (![...snapshot.clients].some(b => b.mapped)) {
        stopSnapshots();
        return;
    }
    // At login the glasses map before the shell has drawn anything: wait for the
    // session to finish starting, then begin taking snapshots.
    if (Main.layoutManager._startingUp) {
        if (!snapshot.startup) {
            snapshot.startup = Main.layoutManager.connect('startup-complete', () => {
                Main.layoutManager.disconnect(snapshot.startup);
                snapshot.startup = 0;
                syncSnapshots();
            });
        }
        return;
    }
    // Never synchronously: a map notification can arrive mid-layout, and painting
    // the scene to a texture right then would re-enter it.
    if (!snapshot.idle) {
        snapshot.idle = GLib.idle_add(GLib.PRIORITY_DEFAULT, () => {
            snapshot.idle = 0;
            if ([...snapshot.clients].some(b => b.mapped))
                takeSnapshot();
            return GLib.SOURCE_REMOVE;
        });
    }
    if (!snapshot.paintId)
        snapshot.paintId = global.stage.connect('after-paint', onStagePainted);
    watchScene();
}

// Holds the background snapshots while an animation runs (counted; release with the returned
// function, once), so animations do not stutter.
export function holdSnapshots() {
    snapshot.held = (snapshot.held ?? 0) + 1;
    let released = false;
    return () => {
        if (released)
            return;
        released = true;
        snapshot.held = Math.max(0, snapshot.held - 1);
        if (!snapshot.held && snapshot.paintId)
            scheduleSnapshot();
    };
}

// A blurred picture of whatever sits behind the glass on screen, from the shared
// snapshot, lined up with the screen. Shell.BlurEffect in background mode cannot
// be rounded, so the glass blurs its own copy.
const Backdrop = GObject.registerClass(
class Backdrop extends St.Widget {
    // sharp: no blur and no tint, the lens draws only its bezel band (the rim layer, Glass._rim).
    _init({sharp = false} = {}) {
        super._init({
            clip_to_allocation: true,
            x_expand: true,
            y_expand: true,
        });
        this._sharp = sharp;
        this._tint = new St.Widget({
            style_class: blurEnabled ? 'dynada-glass-tint' : 'dynada-glass-tint dynada-glass-solid',
        });
        if (!blurEnabled) {
            this.add_child(this._tint);
            return;
        }
        this._shot = new St.Widget();
        this.add_child(this._shot);
        if (!sharp)
            this.add_child(this._tint);
        // The rim layer gets a light blur only: the shape of what is behind stays readable, but
        // the screen's subpixel text (red/blue edges) does not fringe once magnified.
        this._blur = new Shell.BlurEffect({
            mode: Shell.BlurMode.ACTOR,
            radius: sharp ? SHARP_BLUR : BLUR_RADIUS,
            brightness: sharp ? 1 : 0.9,
        });
        this._blurMax = sharp ? SHARP_BLUR : BLUR_RADIUS;
        this.add_effect(this._blur);
        snapshot.clients.add(this);
        this.connect('notify::mapped', () => syncSnapshots());
        this.connect('destroy', () => {
            this._shot = null;
            snapshot.clients.delete(this);
            syncSnapshots();
        });
    }

    // Round themes: the Cam Panel's bright frost, a little more blur.
    setRound(round) {
        if (!this._shot)
            return;
        this._syncLiquid();
        // A theme may tune its frost: blur (times the radius) and brightness (fume: heavier, darker).
        const p = currentPalette();
        if (!this._sharp)
            this._blur.brightness = round ? p.brightness ?? ROUND_BRIGHTNESS : 0.9;
        // Liquid glass comes in Apple's two variants: regular (the default, frostier, for
        // anything with content on it) and clear (very transparent, with a dimming layer; for
        // media-rich scenes and short bold text, like the Siri panel). -liquid-clear: 1 in CSS.
        // tint (iOS 27's clear <-> tinted setting, 0..1): more blur, more dimming, a darker frost.
        const tint = p.liquid ? p.tint ?? 0.5 : 0.5;
        const blur = (this._clear && p.clear_blur ? p.clear_blur : p.blur ?? ROUND_BLUR) * (0.6 + 0.8 * tint);
        this._blurMax = this._sharp ? SHARP_BLUR : round ? Math.round(BLUR_RADIUS * blur) : BLUR_RADIUS;
        const dim = 0.7 + 0.6 * tint;
        this._lens?.set({
            dim_top: this._toneDim ?? (this._clear ? 0.32 : 0.14) * dim,
            dim_bottom: this._toneDim ?? (this._clear ? 0.08 : 0.04) * dim,
            frost: this._toneFrost ?? 0.3 * tint,
            adaptive: this._toneDim === null || this._toneDim === undefined ? 1 : 0,
        });
        this.queue_relayout();
    }

    // A fixed darkness for this glass (null: the theme's), see Glass._syncTheme.
    setTone(dim, frost) {
        if (dim === this._toneDim && frost === this._toneFrost)
            return;
        this._toneDim = dim;
        this._toneFrost = frost;
        this.setRound(isRound());
    }

    setClear(clear) {
        if (clear === Boolean(this._clear))
            return;
        this._clear = clear;
        this.setRound(isRound());
    }

    // content: the scene behind, captured over area {x, y, width, height} (stage coordinates).
    setSnapshot(content, area = null) {
        this._shotArea = content ? area : null;
        this._shot?.set_content(content);
        if (this._shot)
            this.queue_relayout();
    }

    // ios theme: the Liquid Glass lens after the blur (effects run in the order added).
    _syncLiquid() {
        const want = isLiquid();
        if (want === Boolean(this._lens))
            return;
        if (want) {
            this._lens = new LiquidLens();
            // The rim layer bends a sharp picture: much less dispersion, or the colours fringe.
            if (this._sharp)
                this._lens.set({rim_only: 1, dispersion: 0.012});
            this.add_effect(this._lens);
            if (this._shape)
                this._lens.setGeometry(...this._shape);
        } else {
            this.remove_effect(this._lens);
            this._lens = null;
        }
    }

    // The glass's outline, for the lens: logical size and corner radius.
    setShape(width, height, radius, boxH = height) {
        this._shape = [width, height, radius, boxH];
        this._lens?.setGeometry(width, height, radius, boxH);
    }

    get lens() {
        return this._lens ?? null;
    }

    vfunc_get_preferred_width(_forHeight) {
        return [0, 0];
    }

    vfunc_get_preferred_height(_forWidth) {
        return [0, 0];
    }

    vfunc_allocate(box) {
        this.set_allocation(box);
        this._tint.allocate(new Clutter.ActorBox({x1: 0, y1: 0, x2: box.get_width(), y2: box.get_height()}));
        if (!this._shot)
            return;
        // (the sharp rim layer has no tint child; allocating it anyway is harmless)
        // Lined up with the screen, so the blur shows exactly what is behind.
        const [px, py] = this.get_parent().get_transformed_position();
        const x = px + box.x1;
        const y = py + box.y1;
        const area = this._shotArea;
        if (area) {
            this._shot.allocate(new Clutter.ActorBox({x1: area.x - x, y1: area.y - y,
                x2: area.x - x + area.width, y2: area.y - y + area.height}));
            // The glass grew or moved past its capture: capture again soon.
            const glass = this.get_parent();
            // (only the part on the stage counts: the dock runs past the bottom edge, a hidden
            // island past the top, and comparing those parts asked for a capture on every one)
            const [gw, gh] = glass.get_transformed_size();
            const [gx, gy] = glass.get_transformed_position();
            const [sw, sh] = global.stage.get_size();
            const x1 = Math.max(0, gx);
            const y1 = Math.max(0, gy);
            const x2 = Math.min(sw, gx + gw);
            const y2 = Math.min(sh, gy + gh);
            if (x2 > x1 && y2 > y1 && (x1 < area.x - 0.5 || y1 < area.y - 0.5 ||
                x2 > area.x + area.width + 0.5 || y2 > area.y + area.height + 0.5))
                scheduleSnapshot();
        } else {
            this._shot.allocate(new Clutter.ActorBox({x1: 0, y1: 0, x2: 0, y2: 0}));
        }

        // The blur downscales by its radius; on a small actor a large radius would
        // shrink the texture to nothing.
        const side = Math.min(box.get_width(), box.get_height());
        this._blur.enabled = side >= 4;
        this._blur.radius = Math.max(1, Math.min(this._blurMax, Math.floor(side / 3)));
    }
});
// Frosted glass container. Children are stacked (BinLayout) on top of the blur,
// and everything, content included, is clipped to the rounded shape.
export const Glass = GObject.registerClass(
class Glass extends St.Widget {
    // drop: {k, along} hangs the glass from the top edge of the screen (ios theme, glass.js
    // shape()); the caller makes the actor dropRoom(drop) wider on each side than its body.
    _init({radius, drop = null, ...params}) {
        super._init({
            ...params,
            clip_to_allocation: true,
            layout_manager: new Clutter.BinLayout(),
        });
        this._radius = radius;
        this._drop = drop;
        this.backdrop = new Backdrop();
        this.add_child(this.backdrop);
        // A drop's rim refracts the sharp scene, as iOS's does (the frosted backdrop alone bent
        // a blurred picture, and the edge read as no glass at all).
        if (drop && blurEnabled) {
            this._rim = new Backdrop({sharp: true});
            this.add_child(this._rim);
        }
        this._mask = new RoundedMask();
        this.add_effect(this._mask);
        // A drop casts a shadow: a sibling just below it (the glass clips its own children).
        if (drop) {
            this._shadow = new GlassShadow();
            // Destroyed with the parent (C side) before the glass: forget it then.
            this._shadow.connect('destroy', () => (this._shadow = null));
            const sync = () => {
                const shadow = this._shadow;
                if (!shadow)
                    return;
                const show = this.visible && Boolean(this._round) && isLiquid() && Boolean(shadow.placed);
                shadow.opacity = this.opacity;
                if (shadow.visible === show)
                    return;
                shadow.visible = show;
                // The parent's layout does not allocate it; the glass does, on its next allocation.
                if (show)
                    this.queue_relayout();
            };
            this.connect('parent-set', () => {
                const shadow = this._shadow;
                const parent = this.get_parent();
                if (!shadow)
                    return;
                shadow.placed = false;
                shadow.visible = false;
                shadow.get_parent()?.remove_child(shadow);
                if (parent)
                    parent.insert_child_below(shadow, this);
            });
            this.connect('notify::visible', sync);
            this.connect('notify::opacity', sync);
            this._syncShadow = sync;
        }
        this.connect('style-changed', () => {
            this._mask.setFrame(...themeFrame(this));
            this._syncTheme();
        });
        this._mask.setFrame([0, 0, 0, 0], 0);
        this._round = null;
        this._cssRadius = -1;
        this.connect('destroy', () => {
            this._shadow?.destroy();
            this._shadow = null;
            if (this._sweepDelay)
                GLib.source_remove(this._sweepDelay);
            this._sweepDelay = 0;
            this._sweepTimeline?.stop();
            this._jellyTimeline?.stop();
            this._jellyDone = null;
            this._pressTimeline?.stop();
            this._lightWatch?.remove();
            this._lightWatch = null;
        });
    }

    // The frosted backdrop, and the sharp rim layer over it if there is one.
    _backdrops() {
        return this._rim ? [this.backdrop, this._rim] : [this.backdrop];
    }

    // Both lenses get the same numbers (the rim layer draws the same shape and light).
    _lensSet(values) {
        // -liquid-rim scales the specular rim light (the theme's knob; 1 = the lens's own).
        if ('rim' in values)
            values = {...values, rim: values.rim * (this._rimK ?? 1)};
        this.backdrop.lens?.set(values);
        this._rim?.lens?.set(values);
    }

    // The drop's fillet length now (the island stretches its wings under the pointer) and how
    // much its rim is frosted; changes only uniforms, no relayout.
    setDropShape(along, edgeBlur) {
        const d = this._drop;
        if (!d)
            return;
        this._along = along;
        if (this._round && isLiquid()) {
            this._mask.setAttach(d.k, along, dropRoom(d));
            this._lensSet({along, edge_blur: edgeBlur});
        }
    }

    // A drop's actor is wider than its body by the fillet's room on each side.
    _dropRoom() {
        return this._drop && isRound() && isLiquid() ? dropRoom(this._drop) : 0;
    }

    vfunc_get_preferred_width(forHeight) {
        const [min, nat] = super.vfunc_get_preferred_width(forHeight);
        const f = 2 * this._dropRoom();
        return [min + f, nat + f];
    }

    vfunc_allocate(box) {
        super.vfunc_allocate(box);
        const w = box.get_width();
        const h = box.get_height();
        // A hanging drop: children asking for START sit at the top of the box. The bin layout
        // centred them, and while the box is bigger than the shape (a morph, the jelly) the
        // island's content sat in the middle of the box, outside the shape.
        if (this._drop && !this._drop.bottom) {
            const content = this.get_theme_node().get_content_box(new Clutter.ActorBox({x1: 0, y1: 0, x2: w, y2: h}));
            for (const child of this.get_children()) {
                if (child === this.backdrop || child === this._rim || !child.visible ||
                    child.y_align !== Clutter.ActorAlign.START)
                    continue;
                const a = child.get_allocation_box();
                if (Math.abs(a.y1 - content.y1) < 0.5)
                    continue;
                const ch = a.get_height();
                child.allocate(new Clutter.ActorBox({x1: a.x1, y1: content.y1, x2: a.x2, y2: content.y1 + ch}));
            }
        }
        // The rim layer only ever grows (centred on the box, the glass clips it): its textures
        // are allocated once instead of on every resize of a morph, each one a 25-45 ms frame
        // at the start and end of opening and closing (2026-12-02). Whole pixels: its centre may
        // sit half a pixel off the box's, unseen in the rim band.
        if (this._rim) {
            const [cw, ch] = this._rimCap = [
                Math.max(this._rimCap?.[0] ?? 0, Math.ceil(w)),
                Math.max(this._rimCap?.[1] ?? 0, Math.ceil(h)),
            ];
            const ox = Math.floor((cw - w) / 2);
            const oy = Math.floor((ch - h) / 2);
            this._rim.allocate(new Clutter.ActorBox({x1: -ox, y1: -oy, x2: cw - ox, y2: ch - oy}));
        }
        if (this._shadow?.get_parent() === this.get_parent() && w >= 1 && h >= 1) {
            this._shadow.place(box);
            this._shadow.placed = true;
            this._syncShadow();
        }
        // Offscreen effects cannot render an empty texture.
        this._mask.enabled = w >= 1 && h >= 1;
        this._boxSize = [w, h];
        this._applyShape();
    }

    // The shape drawn inside the actor. Normally the actor's own box; while a drop morphs
    // (shapeWidth/shapeHeight set, ios) the actor keeps its size and only these numbers change,
    // so no texture is reallocated and nothing is blurred again per frame (Apple's way: the
    // shape is a distance field, a morph is uniforms).
    _applyShape() {
        const [bw, bh] = this._boxSize ?? [0, 0];
        if (!bw || !bh)
            return;
        const d = this._round && this._drop && isLiquid() ? this._drop : null;
        const f = d ? dropRoom(d) : 0;
        const w = d && this._shapeW !== null && this._shapeW !== undefined ? this._shapeW + 2 * f : bw;
        const h = d && this._shapeH !== null && this._shapeH !== undefined ? this._shapeH : bh;
        // A drop is open at the top: its bottom corners may be as round as it is tall.
        const r = this._round
            ? Math.min(this._cssRadius >= 0 ? this._cssRadius : this._radius, w / 2 - f, f ? h : h / 2)
            : Math.min(CHAMFER, this._radius, w / 2, h / 2);
        const along = d ? this._along ?? d.along : 1;
        this._mask.setAttach(d ? d.k : 0, along, f);
        // drop.bottom: the drop rises from the bottom edge of the screen (the dock).
        const flip = d?.bottom ? 1 : 0;
        this._mask.set_uniform_value('flip', asFloat(flip));
        this._lensSet({attach: d ? 1 : 0, flare: d ? d.k : 0, along, drop_room: f, flip, sheen: this._sheen ?? 0});
        // A drop's free edge curves gently at rest (-liquid-belly, px): its ends curl in a little,
        // the middle stays where it is (so nothing grows out of the box). Full on the pill, none
        // on the open island; in between while it morphs.
        const belly = d ? (this._bellyCss ?? 0) * Math.min(Math.max((150 - h) / 70, 0), 1) : 0;
        this._mask.set_uniform_value('belly', asFloat(belly));
        this._lensSet({belly});
        this._mask.setGeometry(w, h, r, bh);
        for (const b of this._backdrops()) b.setShape(w, h, r, bh);
        if (this._shadow) {
            // The bigger the glass, the deeper and softer its shadow (the closed pill barely
            // lifts off the edge, the open island hangs over the desktop).
            const t = Math.min(Math.max((h - 40) / 380, 0), 1);
            const e = t * t * (3 - 2 * t);
            this._shadow.shade.set({belly});
            this._shadow.shade.set({width: w, height: h, radius: r, box_h: bh, attach: d ? 1 : 0,
                flare: d ? d.k : 0, along, drop_room: f, flip,
                strength: 0.08 + 0.17 * e, sigma: 4 + 12 * e, drop: 1 + 6 * e});
            this._syncShadow?.();
        }
    }

    // The drop's body size while it morphs (null: follow the actor). Setting them only changes
    // uniforms; the parent is asked to lay out again so the icons on the wings follow the body.
    get shapeWidth() {
        return this._shapeW ?? (this._boxSize ? this._boxSize[0] - 2 * this._dropRoom() : this.width - 2 * this._dropRoom());
    }

    set shapeWidth(v) {
        this._shapeW = v;
        this._applyShape();
        this.get_parent()?.queue_relayout();
    }

    get shapeHeight() {
        return this._shapeH ?? (this._boxSize ? this._boxSize[1] : this.height);
    }

    set shapeHeight(v) {
        this._shapeH = v;
        this._applyShape();
        this._feedJelly(v);
    }

    // ---------- Live glass (ios): jelly, press light, the light following the pointer ----------

    // The body's height moves (a morph or a pull): its speed drives a soft spring for how far
    // the middle of the free edge lags behind (it bulges out once the motion stops, wobbles
    // once or twice and settles), and makes the rim's sheen flare a little. Runs only while
    // something moves.
    _feedJelly(h) {
        if (!this._drop || !isLiquid() || !St.Settings.get().enable_animations)
            return;
        const now = GLib.get_monotonic_time() / 1e6;
        if (h === null || h === undefined) {
            this._jellyLast = null;
            return;
        }
        if (this._jellyLast) {
            const dt = now - this._jellyLast.t;
            if (dt > 0.001)
                this._jellySpeed = (h - this._jellyLast.h) / dt;
        }
        this._jellyLast = {t: now, h};
        this._jellyFeedAt = now;
        this._runJelly();
    }

    _runJelly() {
        if (this._jellyTimeline)
            return;
        this._jelly ??= {x: 0, v: 0};
        let last = GLib.get_monotonic_time() / 1e6;
        const scale = (this._drop?.k ?? 17) / 17;
        const tl = new Clutter.Timeline({actor: this, duration: 1000, repeat_count: -1});
        tl.connect('new-frame', () => {
            const now = GLib.get_monotonic_time() / 1e6;
            const dt = Math.min(0.033, now - last);
            last = now;
            // No new height for a moment: the shape stopped.
            const speed = now - (this._jellyFeedAt ?? 0) > 0.05 ? 0 : this._jellySpeed ?? 0;
            const target = Math.max(-12, Math.min(12, -speed * 0.012)) * scale;
            const w = 2 * Math.PI * 3.2, zeta = 0.32;
            const j = this._jelly;
            j.v += (w * w * (target - j.x) - 2 * zeta * w * j.v) * dt;
            j.x += j.v * dt;
            const flare = Math.min(1, Math.abs(speed) / 1800);
            this._mask.set_uniform_value('bulge', asFloat(j.x));
            this._shadow?.shade.set({bulge: j.x});
            this._lensSet({bulge: j.x, sheen: (this._sheen ?? 0) * (1 + 0.9 * flare)});
            if (!speed && Math.abs(j.x) < 0.05 && Math.abs(j.v) < 0.5) {
                j.x = j.v = 0;
                this._mask.set_uniform_value('bulge', asFloat(0));
                this._shadow?.shade.set({bulge: 0});
                this._lensSet({bulge: 0, sheen: this._sheen ?? 0});
                tl.stop();
                this._jellyTimeline = null;
                const done = this._jellyDone;
                this._jellyDone = null;
                done?.();
            }
        });
        this._jellyTimeline = tl;
        tl.start();
    }

    // Calls cb once the jelly has settled (at once if it is still): a morph keeps its big box
    // until then, so the wobble is not cut off.
    afterJelly(cb) {
        if (!this._jellyTimeline) {
            cb();
            return;
        }
        const prev = this._jellyDone;
        this._jellyDone = () => {
            prev?.();
            cb();
        };
    }

    // Light spreading from a point (stage coordinates) and fading, as under a finger on iOS.
    pressAt(stageX, stageY) {
        const lens = this.backdrop.lens;
        if (!lens || !isLiquid() || !St.Settings.get().enable_animations)
            return;
        const [ok, lx, ly] = this.transform_stage_point(stageX, stageY);
        if (!ok)
            return;
        const [w, h] = this._boxSize ?? [this.width, this.height];
        this._lensSet({press_x: lx - w / 2, press_y: ly - h / 2});
        this._pressTimeline?.stop();
        const tl = new Clutter.Timeline({actor: this, duration: 650});
        tl.connect('new-frame', () => {
            const t = tl.get_progress();
            this._lensSet({press: Math.pow(1 - t, 1.6), press_r: 24 + 150 * (1 - Math.pow(1 - t, 2))});
        });
        tl.connect('stopped', () => this._lensSet({press: 0}));
        this._pressTimeline = tl;
        tl.start();
    }

    // The rim's highlight comes from the pointer's side (on a phone it follows the tilt; a
    // laptop has no gyroscope). Near the glass the light turns towards the pointer; far away it
    // goes back to the top left. The pointer watcher only runs while the pointer moves.
    followLight(on) {
        if (!on) {
            this._lightWatch?.remove();
            this._lightWatch = null;
            this._lensSet({light_x: LIGHT[0], light_y: LIGHT[1]});
            return;
        }
        if (this._lightWatch)
            return;
        this._light = [...LIGHT];
        this._lightWatch = getPointerWatcher().addWatch(33, (px, py) => this._aimLight(px, py));
    }

    // Apple: "on interactions, such as locking and unlocking your phone, these lights move in
    // space, causing light to travel around the material, defining its silhouette". Once round
    // the rim, the sheen swelling and settling, then the light goes back where it was.
    sweepLight(delay = 0, duration = 1500) {
        if (!this._drop || !St.Settings.get().enable_animations)
            return;
        this._sweepTimeline?.stop();
        if (this._sweepDelay)
            GLib.source_remove(this._sweepDelay);
        this._sweepDelay = GLib.timeout_add(GLib.PRIORITY_DEFAULT, delay, () => {
            this._sweepDelay = 0;
            if (!this.backdrop.lens || !isLiquid() || !this.mapped)
                return GLib.SOURCE_REMOVE;
            const from = this._light ?? LIGHT;
            const start = Math.atan2(from[1], from[0]);
            const timeline = this._sweepTimeline = new Clutter.Timeline({actor: this, duration});
            timeline.connect('new-frame', () => {
                const p = timeline.get_progress();
                const turn = 1 - (1 - p) ** 3;
                const a = start + turn * 2 * Math.PI;
                this._lensSet({light_x: Math.cos(a), light_y: Math.sin(a),
                    sheen: (this._sheen ?? 0) + 0.9 * Math.sin(Math.PI * p)});
            });
            timeline.connect('stopped', () => {
                if (this._sweepTimeline === timeline)
                    this._sweepTimeline = null;
                const light = this._light ?? LIGHT;
                this._lensSet({light_x: light[0], light_y: light[1], sheen: this._sheen ?? 0});
            });
            timeline.start();
            return GLib.SOURCE_REMOVE;
        });
    }

    _aimLight(px, py) {
        if (this._sweepTimeline)
            return;
        const lens = this.backdrop.lens;
        if (!lens || !this.mapped || !isLiquid())
            return;
        const [x, y] = this.get_transformed_position();
        const [w, h] = this.get_transformed_size();
        const cx = x + w / 2;
        const cy = this._drop?.bottom ? y + h - this.shapeHeight / 2 : y + this.shapeHeight / 2;
        const dx = px - cx, dy = py - cy;
        const dist = Math.hypot(dx, dy) || 1;
        // How much the pointer pulls the light: fully within ~half a screen of the glass.
        const pull = Math.max(0, Math.min(1, 1.4 - dist / 700));
        let lx = LIGHT[0] * (1 - pull) + (dx / dist) * pull;
        let ly = LIGHT[1] * (1 - pull) + (dy / dist) * pull;
        const n = Math.hypot(lx, ly) || 1;
        lx /= n;
        ly /= n;
        // Only redraw for a visible change (about 3 degrees).
        if (Math.abs(lx - this._light[0]) + Math.abs(ly - this._light[1]) < 0.05)
            return;
        this._light = [lx, ly];
        this._lensSet({light_x: lx, light_y: ly});
    }

    // Only the visible body takes the pointer (a drop's actor is much wider than its body, and
    // the island felt hard to leave).
    vfunc_pick(context) {
        const f = this._dropRoom();
        if (!f || !this.reactive || !this.visible)
            return super.vfunc_pick(context);
        const [w, h] = this._boxSize ?? [this.width, this.height];
        const bw = this.shapeWidth;
        const bh = this.shapeHeight;
        const x1 = (w - bw) / 2;
        const y1 = this._drop?.bottom ? Math.max(0, h - bh) : 0;
        context.log_pick(new Clutter.ActorBox({x1, y1, x2: x1 + bw, y2: y1 + Math.min(bh, h)}), this);
        // Faded-out views take no clicks.
        for (const child of this.get_children()) {
            if (child.visible && child.opacity > 0)
                child.pick(context);
        }
    }

    // Round themes may set the radius from the stylesheet (-glass-radius: 999px for a pill);
    // the theme switches live, and every actor is restyled when it does.
    _syncTheme() {
        const round = isRound();
        const [ok, css] = this.get_theme_node().lookup_length('-glass-radius', false);
        const radius = ok ? css : -1;
        const theme = `${currentPalette().name}:${currentPalette().tint}`;
        const [hasClear, clear] = this.get_theme_node().lookup_double('-liquid-clear', false);
        for (const b of this._backdrops()) b.setClear(hasClear && clear > 0.5);
        // A glass may ask for its own darkness: -liquid-dim (0..1, how much of what is behind is
        // darkened) and -liquid-frost (0..1 towards a dark grey), like the island in the design sketch.
        const node = this.get_theme_node();
        const [hasDim, dim] = node.lookup_double('-liquid-dim', false);
        const [hasFrost, frost] = node.lookup_double('-liquid-frost', false);
        for (const b of this._backdrops()) b.setTone(hasDim ? dim : null, hasFrost ? frost : null);
        const [hasSheen, sheen] = node.lookup_double('-liquid-sheen', false);
        this._sheen = hasSheen ? sheen : 0;
        const [hasBelly, belly] = node.lookup_double('-liquid-belly', false);
        this._bellyCss = hasBelly ? belly : 0;
        const [hasRim, rimK] = node.lookup_double('-liquid-rim', false);
        this._rimK = hasRim ? rimK : 1;
        this._lensSet({sheen: this._sheen, rim: 0.7});
        if (round === this._round && theme === this._theme && radius === this._cssRadius)
            return;
        if (round !== this._round || theme !== this._theme)
            for (const b of this._backdrops()) b.setRound(round);
        this._round = round;
        this._theme = theme;
        this._cssRadius = radius;
        this.queue_relayout();
    }

    setRadius(radius) {
        if (radius === this._radius)
            return;
        this._radius = radius;
        this.queue_relayout();
    }

    // Call when the glass moves without being re-laid out (translation, etc.).
    syncBackdrop() {
        for (const b of this._backdrops()) b.queue_relayout();
    }
});
