"""Generate expressive, layered .wav sound effects for Baguette & Bark."""
import os
import wave
import numpy as np

OUT_DIR = "assets/audio"
os.makedirs(OUT_DIR, exist_ok=True)
SR = 22050


def save_wav(name, samples):
    samples = np.clip(samples, -1.0, 1.0)
    pcm = (samples * 32767).astype(np.int16)
    path = os.path.join(OUT_DIR, name)
    with wave.open(path, "w") as wf:
        wf.setnchannels(1)
        wf.setsampwidth(2)
        wf.setframerate(SR)
        wf.writeframes(pcm.tobytes())


def env_exp(t, decay):
    return np.exp(-t * decay)


def lowpass(sig, alpha=0.25):
    out = np.zeros_like(sig)
    acc = 0.0
    for i, x in enumerate(sig):
        acc += alpha * (x - acc)
        out[i] = acc
    return out


rng = np.random.default_rng(42)

# 1. Footstep (soft stone tap)
t = np.linspace(0, 0.09, int(SR * 0.09), endpoint=False)
step = (np.sin(2 * np.pi * (140 - 60 * t / 0.09) * t) * 0.45 + lowpass(rng.normal(0, 0.4, len(t)), 0.35)) * env_exp(t, 45)
save_wav("sfx_step.wav", step * 0.55)

# 2. Jump (springy upward chirp)
t = np.linspace(0, 0.22, int(SR * 0.22), endpoint=False)
freq = 210 + 340 * (t / 0.22) ** 0.7
jump = np.sin(2 * np.pi * np.cumsum(freq) / SR) * env_exp(t, 12) * 0.5
save_wav("sfx_jump.wav", jump)

# 3. Dodge roll (whoosh)
t = np.linspace(0, 0.26, int(SR * 0.26), endpoint=False)
noise = lowpass(rng.normal(0, 1.0, len(t)), 0.18)
whoosh = noise * np.sin(np.pi * t / 0.26) * 0.7 + np.sin(2 * np.pi * 120 * t) * env_exp(t, 16) * 0.25
save_wav("sfx_dodge.wav", whoosh)

# 4. Dog bark (energetic double-bark!)
def one_bark(dur=0.14, base_f=420):
    tt = np.linspace(0, dur, int(SR * dur), endpoint=False)
    f = base_f + 260 * np.sin(np.pi * tt / dur) - 180 * (tt / dur)
    ph = 2 * np.pi * np.cumsum(f) / SR
    sig = (np.sin(ph) * 0.55 + np.sin(2 * ph) * 0.30 + np.sin(3 * ph) * 0.15)
    sig += lowpass(rng.normal(0, 0.25, len(tt)), 0.4)
    return sig * np.sin(np.pi * tt / dur) ** 0.6 * env_exp(tt, 8)

gap = np.zeros(int(SR * 0.05))
bark = np.concatenate([one_bark(0.13, 440), gap, one_bark(0.15, 490)])
save_wav("sfx_bark.wav", bark * 0.85)

# 5. Croissant crunch + happy heal chime
t = np.linspace(0, 0.42, int(SR * 0.42), endpoint=False)
crunch = rng.normal(0, 0.7, len(t)) * ((np.sin(2 * np.pi * 24 * t) > 0).astype(float)) * env_exp(t, 11)
chime = (np.sin(2 * np.pi * 660 * t) * env_exp(t, 7) + np.sin(2 * np.pi * 880 * np.maximum(0, t - 0.08)) * env_exp(np.maximum(0, t - 0.08), 8) * (t >= 0.08)) * 0.35
save_wav("sfx_croissant.wav", crunch * 0.5 + chime)

# 6. Flour pack poof (soft explosive puff)
t = np.linspace(0, 0.45, int(SR * 0.45), endpoint=False)
poof = lowpass(rng.normal(0, 1.0, len(t)), 0.22) * (1.0 - np.exp(-t * 90)) * env_exp(t, 7.5)
thump = np.sin(2 * np.pi * (110 * np.exp(-t * 10)) * t) * env_exp(t, 14) * 0.5
save_wav("sfx_flour_poof.wav", poof * 0.85 + thump)

# 7. Baguette swing (crisp wooden swoosh)
t = np.linspace(0, 0.20, int(SR * 0.20), endpoint=False)
swing = lowpass(rng.normal(0, 1.0, len(t)), 0.3) * np.sin(np.pi * t / 0.20) * 0.65
save_wav("sfx_baguette_swing.wav", swing)

# 8. Baguette hit (crunchy wooden-snap whack!)
t = np.linspace(0, 0.26, int(SR * 0.26), endpoint=False)
crack = rng.normal(0, 1.0, len(t)) * env_exp(t, 38) * 0.85
wood = (np.sin(2 * np.pi * 310 * t) * 0.5 + np.sin(2 * np.pi * 740 * t) * 0.35 + np.sin(2 * np.pi * 1180 * t) * 0.2) * env_exp(t, 28)
punch = np.sin(2 * np.pi * (150 * np.exp(-t * 18)) * t) * env_exp(t, 20) * 0.6
save_wav("sfx_baguette_hit.wav", (crack + wood + punch) * 0.75)

# 9. Player hurt (low impact grunt)
t = np.linspace(0, 0.25, int(SR * 0.25), endpoint=False)
hurt = (np.sin(2 * np.pi * (190 - 95 * t / 0.25) * t) + 0.4 * rng.normal(0, 0.5, len(t))) * env_exp(t, 12)
save_wav("sfx_hurt.wav", hurt * 0.65)

# 10. Rat squeak
t = np.linspace(0, 0.16, int(SR * 0.16), endpoint=False)
f = 1900 + 800 * np.sin(2 * np.pi * 9 * t) - 500 * (t / 0.16)
squeak = np.sin(2 * np.pi * np.cumsum(f) / SR) * np.sin(np.pi * t / 0.16) * 0.45
save_wav("sfx_rat_squeak.wav", squeak)

# 11. Zombie groan
t = np.linspace(0, 0.45, int(SR * 0.45), endpoint=False)
f = 115 - 28 * (t / 0.45) + 8 * np.sin(2 * np.pi * 14 * t)
ph = 2 * np.pi * np.cumsum(f) / SR
groan = (np.sin(ph) * 0.6 + np.sin(2 * ph) * 0.3 + np.sin(3 * ph) * 0.2) * np.sin(np.pi * t / 0.45) * 0.55
save_wav("sfx_zombie_groan.wav", groan)

# 12. Craft Flour Pack (snappy tie + sparkle)
t = np.linspace(0, 0.32, int(SR * 0.32), endpoint=False)
craft = (np.sin(2 * np.pi * 523 * t) * env_exp(t, 12) + np.sin(2 * np.pi * 784 * np.maximum(0, t - 0.1)) * env_exp(np.maximum(0, t - 0.1), 10) * (t >= 0.1)) * 0.45
save_wav("sfx_craft.wav", craft)

# 13. Wave Siren Alert (dramatic French-style 2-tone klaxon)
t = np.linspace(0, 0.9, int(SR * 0.9), endpoint=False)
tone_f = np.where((t % 0.45) < 0.225, 440.0, 587.3)
siren = (np.sin(2 * np.pi * np.cumsum(tone_f) / SR) * 0.4 + np.sin(4 * np.pi * np.cumsum(tone_f) / SR) * 0.15) * np.sin(np.pi * t / 0.9) ** 0.3
save_wav("sfx_siren.wav", siren * 0.55)

# 14. Level clear / Victory fanfare
def fanfare(notes, dur_each=0.14):
    parts = []
    for f in notes:
        tt = np.linspace(0, dur_each, int(SR * dur_each), endpoint=False)
        s = (np.sin(2 * np.pi * f * tt) * 0.55 + np.sin(4 * np.pi * f * tt) * 0.2) * env_exp(tt, 5)
        parts.append(s)
    return np.concatenate(parts)

save_wav("sfx_level_clear.wav", fanfare([523.25, 659.25, 783.99, 1046.5], 0.13) * 0.65)
save_wav("sfx_victory.wav", fanfare([523.25, 659.25, 783.99, 659.25, 1046.5], 0.16) * 0.7)
save_wav("sfx_gameover.wav", fanfare([392.0, 349.23, 311.13, 261.63], 0.22) * 0.6)

print("All SFX generated successfully!")
