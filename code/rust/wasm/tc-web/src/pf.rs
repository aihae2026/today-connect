//! deploy/paper-flip.js 의 계산부 — 빛(spec)·이징·휘는 칸의 각도/명암·장마다 깊이/그림자·넘김 그림자·칸 HTML.
//! 삼각함수·거듭제곱은 **JS 의 Math 를 그대로 부른다**(브라우저 Math 와 마지막 비트까지 같게 — toFixed 경계에서 갈리지 않도록).
use crate::js::{self, jget};
use serde_json::{json, Value};
use wasm_bindgen::prelude::*;

#[wasm_bindgen]
extern "C" {
    #[wasm_bindgen(js_namespace = Math, js_name = sin)]
    fn msin(x: f64) -> f64;
    #[wasm_bindgen(js_namespace = Math, js_name = cos)]
    fn mcos(x: f64) -> f64;
    #[wasm_bindgen(js_namespace = Math, js_name = pow)]
    fn mpow(x: f64, y: f64) -> f64;
}
const PI: f64 = std::f64::consts::PI;
const RAD: f64 = PI / 180.0;
const KEY: f64 = 34.0;
const FILL: f64 = -30.0;

/// JS Number#toFixed(f) — 정확한 10진 전개에서 반올림(같으면 큰 쪽).
pub fn to_fixed(x: f64, f: usize) -> String {
    if !x.is_finite() {
        return js::num_str(x);
    }
    if x.abs() >= 1e21 {
        return js::num_str(x);
    }
    let neg = x < 0.0;
    let a = x.abs();
    let full = format!("{:.1100}", a); // 배정밀도의 10진 전개는 1074 자리 안에서 끝난다 — 정확값
    let (ip, fp) = full.split_once('.').unwrap();
    let mut digits: Vec<u8> = ip.bytes().chain(fp.bytes().take(f)).map(|b| b - b'0').collect();
    let rest = &fp[f..];
    if rest.as_bytes().first().map(|b| *b >= b'5').unwrap_or(false) {
        let mut i = digits.len();
        loop {
            if i == 0 {
                digits.insert(0, 1);
                break;
            }
            i -= 1;
            if digits[i] == 9 {
                digits[i] = 0;
            } else {
                digits[i] += 1;
                break;
            }
        }
    }
    let il = digits.len() - f;
    let mut s: String = digits[..il].iter().map(|d| (b'0' + d) as char).collect();
    let s0 = s.trim_start_matches('0');
    s = if s0.is_empty() { "0".into() } else { s0.to_string() };
    if f > 0 {
        s.push('.');
        s.extend(digits[il..].iter().map(|d| (b'0' + d) as char));
    }
    if neg {
        format!("-{}", s)
    } else {
        s
    }
}
pub fn spec(n: f64) -> f64 {
    let a = mpow(jmax(0.0, mcos((n - KEY) * RAD)), 14.0);
    let b = mpow(jmax(0.0, mcos((n - FILL) * RAD)), 14.0) * 0.7;
    if a.is_nan() || b.is_nan() {
        f64::NAN
    } else {
        a.max(b)
    }
}
fn jmin(a: f64, b: f64) -> f64 {
    if a.is_nan() || b.is_nan() {
        f64::NAN
    } else {
        a.min(b)
    }
}
fn jmax(a: f64, b: f64) -> f64 {
    if a.is_nan() || b.is_nan() {
        f64::NAN
    } else {
        a.max(b)
    }
}
pub fn ease(name: &str, t: f64) -> f64 {
    match name {
        "linear" => t,
        "inout" => {
            if t < 0.5 {
                4.0 * t * t * t
            } else {
                1.0 - mpow(-2.0 * t + 2.0, 3.0) / 2.0
            }
        }
        "back" => {
            let c1 = 1.70158;
            let c3 = c1 + 1.0;
            1.0 + c3 * mpow(t - 1.0, 3.0) + c1 * mpow(t - 1.0, 2.0)
        }
        _ => 1.0 - mpow(1.0 - t, 3.0),
    }
}
fn n(v: &Value) -> f64 {
    js::to_number(v)
}
/// _shape(A, dir) — 칸마다 [rotateY 각, litF, litB, glsF, glsB] 글자와 reach
pub fn shape(a: f64, dir: f64, o: &Value, nseg: usize, w: f64, pw: f64) -> Value {
    let p = a / 180.0;
    let b = n(jget(o, "bend")) * mpow(msin(p * PI), 0.8);
    let gate = n(jget(o, "gloss")) * jmin(1.0, b / 5.0);
    let grab = n(jget(o, "grab"));
    let sh = n(jget(o, "shadow"));
    let mut prev = a;
    let mut x = 0.0;
    let mut segs = vec![];
    for k in 0..nseg {
        let th = jmax(0.0, jmin(180.0, a + dir * b * mpow((k as f64 + 0.5) / nseg as f64, grab)));
        let rot = to_fixed(prev - th, 3);
        prev = th;
        let c = mcos(th * RAD);
        x += w * c;
        segs.push(json!([
            rot,
            to_fixed(jmin(0.95, sh * 0.92 * jmax(0.0, 1.0 - c)), 3),
            to_fixed(jmin(0.95, sh * 0.92 * jmax(0.0, 1.0 + c)), 3),
            to_fixed(gate * spec(th), 3),
            to_fixed(gate * spec(th - 180.0), 3)
        ]));
    }
    json!({ "segs": segs, "reach": js::num(x / pw) })
}
/// _paint 의 깊이 — topZ·sweepZ·liveZ
pub fn depths(thick: f64, l: f64) -> (f64, f64, f64) {
    let t = jmax(thick, 0.05);
    let top = 1.2 + jmin(8.0, t * l);
    (top, top + 0.6, top + 2.4)
}
/// 장 하나 — transform·zIndex(+ 정지한 장이면 명암·그림자)
pub fn leaf(i: f64, index: f64, l: f64, a: f64, on: bool, bent: bool, o: &Value) -> Value {
    let t = jmax(n(jget(o, "thick")), 0.05);
    let (_, _, live) = depths(n(jget(o, "thick")), l);
    let z = if on { live } else { 1.2 + if i < index { jmin(8.0, t * (i + 1.0)) } else { jmin(8.0, t * (l - i)) } };
    let mut r = json!({
        "transform": format!("translateZ({}px) rotateY({}deg)", js::num_str(z), js::num_str(-a)),
        "zIndex": js::num(if on { l + 20.0 } else if i < index { i + 1.0 } else { l - i }),
    });
    if !on || !bent {
        let sh = n(jget(o, "shadow"));
        let up = msin(a * RAD);
        let cos = mcos(a * RAD);
        let edge = 2.0 + 24.0 * up;
        r["shadeF"] = json!(to_fixed(sh * 0.45 * (1.0 - cos), 3));
        r["shadeB"] = json!(to_fixed(sh * 0.45 * (1.0 + cos), 3));
        r["drop"] = json!(format!("0 {}px {}px rgba(0,0,0,{})", to_fixed(edge * 0.5, 1), to_fixed(edge + n(jget(o, "spread")) * up, 1), to_fixed(sh * (0.42 * up + 0.10), 3)));
    }
    r
}
/// 넘김 그림자(sweep) 두 장
pub fn sweep(angle: f64, reach: f64, l: f64, o: &Value) -> Value {
    let (_, sweep_z, _) = depths(n(jget(o, "thick")), l);
    let sh = n(jget(o, "shadow"));
    let p = angle / 180.0;
    let fade = jmin(1.0, jmin(7.0 * p, 7.0 * (1.0 - p)));
    let depth = sh * fade * (0.4 + 0.6 * msin(p * PI));
    let r = jmax(0.0, reach);
    let lft = jmax(0.0, -reach);
    let cz = 1.0 - sweep_z / n(jget(o, "persp"));
    let tr = |v: f64| format!("translateZ({}px) scale({}) scaleX({})", js::num_str(sweep_z), to_fixed(cz, 4), to_fixed(0.04 + 0.96 * v, 3));
    json!({
        "blur": format!("blur({}px)", js::num_str(n(jget(o, "spread")) * 0.55)),
        "zIndex": js::num(l + 10.0),
        "opR": to_fixed(depth * jmin(1.0, r * 1.6), 3), "trR": tr(r),
        "opL": to_fixed(depth * jmin(1.0, lft * 1.6), 3), "trL": tr(lft),
    })
}
pub fn base_shadow(shadow: f64) -> String {
    format!("0 1px 0 rgba(255,255,255,.5) inset, 0 22px 34px -18px rgba(0,0,0,{})", to_fixed(shadow * 0.78, 3))
}
/// _makeBend 의 칸 하나 innerHTML
pub fn seg_html(k: f64, nseg: f64, w: f64, pw: f64, ph: f64) -> String {
    let ws = js::num_str(w + 0.7);
    format!(
        "<div class=\"pf-slice pf-front\" style=\"width:{ws}px\"><div class=\"pf-face pf-front\" style=\"left:{}px;width:{}px;height:{}px\"></div><div class=\"pf-lit\"></div><div class=\"pf-gloss\"></div></div><div class=\"pf-slice pf-back\" style=\"width:{ws}px\"><div class=\"pf-face pf-back\" style=\"left:{}px;width:{}px;height:{}px\"></div><div class=\"pf-lit\"></div><div class=\"pf-gloss\"></div></div>",
        js::num_str(-k * w),
        js::num_str(pw),
        js::num_str(ph),
        js::num_str(-(nseg - 1.0 - k) * w),
        js::num_str(pw),
        js::num_str(ph)
    )
}
pub fn dispatch(name: &str, args: &Value) -> Option<Result<Value, String>> {
    let g = |i: usize| args.get(i).unwrap_or(&Value::Null);
    let f = |i: usize| js::to_number(g(i));
    Some(Ok(match name {
        "pf.spec" => js::num(spec(f(0))),
        "pf.ease" => js::num(ease(g(0).as_str().unwrap_or(""), f(1))),
        "pf.shape" => shape(f(0), f(1), g(2), f(3) as usize, f(4), f(5)),
        "pf.leaf" => leaf(f(0), f(1), f(2), f(3), js::truthy(g(4)), js::truthy(g(5)), g(6)),
        "pf.sweep" => sweep(f(0), f(1), f(2), g(3)),
        "pf.baseShadow" => json!(base_shadow(f(0))),
        "pf.segHtml" => json!(seg_html(f(0), f(1), f(2), f(3), f(4))),
        "pf.toFixed" => json!(to_fixed(f(0), f(1) as usize)),
        _ => return None,
    }))
}
