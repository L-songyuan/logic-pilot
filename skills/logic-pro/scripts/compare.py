"""Short-window, local A/B measurements. No audio output, model, playback or DAW access."""

import argparse
import json
import math
import sys
from pathlib import Path

import numpy as np
from scipy import signal


def rms(x):
    return np.sqrt(np.mean(np.square(x)))


def side_bands(mid, side, rate):
    """Measure width per band. Silence carries no width information."""
    power = []
    for channel in (mid, side):
        f, p = signal.welch(channel, rate, nperseg=min(len(channel), 8192), detrend=False)
        power.append(p)
    total = power[0] + power[1]
    threshold = total.sum() * 1e-8
    widths = {}
    for low, high in ((20, 120), (120, 2000), (2000, min(20000, rate / 2))):
        band = (f >= low) & (f < high)
        energy = total[band].sum()
        widths[f"{low}-{high:g}"] = float(power[1][band].sum() / energy) if energy > threshold else None
    return widths


def stats(x, rate):
    level = rms(x)
    peaks = np.max(abs(x))
    result = {
        "channels": x.shape[1],
        "rmsDb": 20 * np.log10(level),
        "samplePeakDb": 20 * np.log10(peaks),
        "atFullScale": int(np.sum(abs(x) >= 1)),
    }
    if x.shape[1] == 2:
        left, right = x.T
        mid = (left + right) / 2
        side = (left - right) / 2
        result.update(
            sideFraction=(rms(side) / level) ** 2,
            sideFractionByHz=side_bands(mid, side, rate),
            monoRmsRatio=rms(mid) / level,
            correlation=(
                float(np.corrcoef(left, right)[0, 1]) if min(left.std(), right.std()) > 1e-10 else None
            ),
        )
    return result


def lag_estimate(a, b, bound):
    # Positive lag means b is later. Sum per-channel correlations so that a
    # signal with inverted L/R channels doesn't disappear in a mono downmix.
    a, b = a - a.mean(axis=0), b - b.mean(axis=0)
    if a.shape[1] != b.shape[1]:
        a, b = a.mean(axis=1, keepdims=True), b.mean(axis=1, keepdims=True)
    denom = np.linalg.norm(a) * np.linalg.norm(b)
    if denom < 1e-12:
        return 0, 0.0, False
    start = len(a) - 1
    cross = (
        sum(
            signal.correlate(y, x, method="fft")[start - bound : start + bound + 1]
            for x, y in zip(a.T, b.T)
        )
        / denom
    )
    i = int(np.argmax(abs(cross)))
    peaks = signal.find_peaks(abs(cross))[0]
    alternatives = [abs(cross[j]) for j in peaks if j != i]
    stable = (
        0 < i < len(cross) - 1
        and abs(cross[i]) >= 0.5
        and max(alternatives, default=0) < abs(cross[i]) * 0.95
    )
    return i - bound, cross[i], bool(stable)


def magnitude(x, rate, size):
    # Retain anti-phase content by pooling power, not waveforms.
    power = 0
    for ch in x.T:
        z = signal.stft(ch, fs=rate, nperseg=size, noverlap=3 * size // 4)[2]
        power += abs(z) ** 2
    return np.sqrt(power / x.shape[1])


def mel_power(mag, rate):
    f = np.linspace(0, rate / 2, len(mag))
    edges = 700 * np.expm1(np.linspace(0, np.log1p(rate / 1400), 50))
    a, b, c = (p[:, None] for p in (edges[:-2], edges[1:-1], edges[2:]))
    bank = np.maximum(0, np.minimum((f - a) / (b - a), (c - f) / (c - b)))
    return bank @ (mag**2)


def db_error(a, b):
    floor = max(a.max(), b.max()) * 1e-4
    return np.mean(abs(20 * np.log10(np.maximum(a, floor) / np.maximum(b, floor))))


def envelope(x, rate, window_ms=8, hop_ms=2):
    """RMS trajectory for fitting. Times refer to the starting edge of each window."""
    size, hop = round(rate * window_ms / 1000), round(rate * hop_ms / 1000)
    if not 1 <= hop <= size <= len(x):
        raise ValueError("Invalid RMS window or hop.")
    energy = np.mean(x**2, axis=1)
    sums = np.r_[0, np.cumsum(energy, dtype=float)]
    return np.sqrt(np.maximum((sums[size:] - sums[:-size])[::hop] / size, 0))


def compare(a, b, rate, max_lag_ms=0):
    """Compare equal length float arrays (frames, channels) at the same sample rate."""
    a, b = (np.asarray(x, dtype=float) for x in (a, b))
    if not (
        8000 <= rate <= 192000
        and len(a) == len(b)
        and 4096 <= len(a) <= 1500000
        and 0 <= max_lag_ms <= 500
    ):
        raise ValueError("Check rate, window lengths and alignment limit.")
    for x in (a, b):
        if x.ndim != 2 or x.shape[1] not in (1, 2) or not np.isfinite(x).all() or rms(x) < 1e-9:
            raise ValueError("Require non-silent, finite mono or stereo windows.")
    bound = round(max_lag_ms * rate / 1000)
    if bound > len(a) // 4:
        raise ValueError("Use an alignment limit within a quarter of the excerpt.")
    lag, corr, reliable = lag_estimate(a, b, bound) if bound else (0, None, False)
    offset = lag if reliable else 0
    if offset:
        a = a[max(0, -offset) : len(a) - max(0, offset)]
        b = b[max(0, offset) : len(b) - max(0, -offset)]
    if min(rms(a), rms(b)) < 1e-9 or len(a) < 4096:
        raise ValueError("Too little material after alignment.")
    result = {
        "sampleRate": rate,
        "framesCompared": len(a),
        "lagSamples": lag,
        "alignment": (
            "applied" if offset else "aligned" if reliable else "uncertain" if bound else "off"
        ),
        "alignmentCorrelation": corr,
        "appliedShiftSamples": -offset,
        "a": stats(a, rate),
        "b": stats(b, rate),
        "spectra": [],
    }
    # Remove only global gain for the shape comparison. Stats above retain
    # the measured levels. A listening test needs a separate LUFS match.
    a, b = a / rms(a), b / rms(b)
    ea, eb = envelope(a, rate), envelope(b, rate)
    result["envelopeRmse"] = rms(ea - eb)
    result["attackRmse"] = rms(np.maximum(np.diff(ea), 0) - np.maximum(np.diff(eb), 0))
    for size in (256, 1024, 4096):
        ref, other = magnitude(a, rate, size), magnitude(b, rate, size)
        result["spectra"].append(
            {
                "fft": size,
                "convergence": np.linalg.norm(other - ref) / np.linalg.norm(ref),
                "logMagnitudeMaeDb": db_error(ref, other),
            }
        )
        if size == 4096:
            result["melMaeDb"] = db_error(
                np.sqrt(mel_power(ref, rate)), np.sqrt(mel_power(other, rate))
            )
    return result


def excerpt(path, start, seconds):
    import soundfile as sf

    if not (Path(path).is_file() and math.isfinite(start) and start >= 0 and 0.1 <= seconds <= 20):
        raise ValueError("Use a local file and a 0.1–20 second window.")
    with sf.SoundFile(path) as f:
        n = round(seconds * f.samplerate)
        pos = round(start * f.samplerate)
        if f.channels not in (1, 2) or n > 1500000 or pos + n > len(f):
            raise ValueError("Check channel count, available duration and frame limit.")
        f.seek(pos)
        data = f.read(n, always_2d=True)
        if len(data) != n:
            raise ValueError("Incomplete read.")
        return data, f.samplerate


if __name__ == "__main__":
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("a")
    parser.add_argument("b")
    parser.add_argument("--start-a", type=float, default=0)
    parser.add_argument("--start-b", type=float, default=0)
    parser.add_argument("--seconds", type=float, required=True)
    parser.add_argument("--max-lag-ms", type=float, default=0)
    args = parser.parse_args()
    try:
        a, sr = excerpt(args.a, args.start_a, args.seconds)
        b, rate = excerpt(args.b, args.start_b, args.seconds)
        if sr != rate:
            raise ValueError("Align sample rates explicitly before comparing files.")
        report = compare(a, b, sr, args.max_lag_ms)
        print(json.dumps(report, allow_nan=False, separators=(",", ":")))
    except (ImportError, OSError, ValueError, RuntimeError, OverflowError) as exc:
        sys.exit(str(exc))
