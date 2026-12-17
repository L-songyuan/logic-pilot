"""Convert a numeric gesture on stdin to editable Vital, Logic or MIDI data. No file or DAW writes."""

import heapq
import json
import math
import sys

import numpy as np
from scipy.interpolate import PchipInterpolator

# Value bounds, default tolerance in target units, point limit.
TARGETS = {
    "lfo": (0, 1, 0.015, 24),
    "plugin": (0, 1, 0.002, 4096),
    "send": (0, 1, 0.002, 4096),
    "volume": (-144, 6, 0.15, 4096),
    "pan": (-64, 63, 0.25, 4096),
    "bend": (-8192, 8191, 64, 4096),
    "cc": (0, 127, 1, 4096),
    "pressure": (0, 127, 1, 4096),
    "polyPressure": (0, 127, 1, 4096),
}


def require(ok, message):
    if not ok:
        raise ValueError(message)


def evaluate(x, y, grid, shape, handles):
    if shape == "pchip":
        return PchipInterpolator(x, y)(grid)
    i = np.clip(np.searchsorted(x, grid, side="right") - 1, 0, len(x) - 2)
    u = (grid - x[i]) / (x[i + 1] - x[i])
    if shape == "exp":
        u = np.expm1(4 * u) / math.expm1(4)
    elif shape == "log":
        u = np.log1p(u * math.expm1(4)) / 4
    elif shape == "smooth":
        u = u * u * (3 - 2 * u)
    elif shape == "bezier":
        require(
            len(handles) == 2 and all(0 <= h <= 1 for h in handles), "Use two control heights in [0,1]."
        )
        a, b = handles
        u = 3 * (1 - u) ** 2 * u * a + 3 * (1 - u) * u * u * b + u**3
    else:
        require(shape == "linear", "Unknown shape.")
    return y[i] + (y[i + 1] - y[i]) * u


def simplify(x, y, tolerance, cap, volume, knots):
    # Subdivide the worst residual first. Logic interpolates its encoded
    # fader values between nodes, so estimate in that domain before testing dB.
    encoded = np.where(y == -144, 0, 10 ** (y / 40)) if volume else y
    work = []
    # Preserve authored breakpoints whenever they fit. Dense measured
    # contours may have more samples than the destination can represent.
    keep = knots.tolist() if len(knots) <= cap else [0, len(x) - 1]

    def segment(a, b):
        if b <= a + 1:
            return
        q = np.interp(x[a + 1 : b], [x[a], x[b]], [encoded[a], encoded[b]])
        if volume:
            q = 40 * np.log10(np.maximum(q, 1e-12))
            if encoded[a] == encoded[b] == 0:
                q.fill(-144)
        errors = np.abs(y[a + 1 : b] - q)
        j = int(np.argmax(errors))
        heapq.heappush(work, (-float(errors[j]), a + 1 + j, a, b))

    for k in range(1, len(keep)):
        segment(keep[k - 1], keep[k])
    while work and -work[0][0] > tolerance and len(keep) < cap:
        _, i, a, b = heapq.heappop(work)
        keep.append(i)
        segment(a, i)
        segment(i, b)
    return sorted(keep), -work[0][0] if work else 0.0


def design(
    target,
    knots,
    *,
    shape="pchip",
    unit=None,
    bpm=None,
    error=None,
    limit=None,
    repeat=1,
    reverse=False,
    handles=(0.2, 0.8),
    channel=1,
    controller=None,
    pitch=None,
):
    require(target in TARGETS, "Unknown target.")
    lo, hi, default_error, cap = TARGETS[target]
    budget = cap if limit is None else limit
    tol = default_error if error is None else error
    require(
        type(budget) is int and 2 <= budget <= cap and math.isfinite(tol) and tol >= 0,
        "Invalid budget or tolerance.",
    )
    require(
        type(repeat) is int and 1 <= repeat <= 128 and type(reverse) is bool,
        "Invalid repeat or reverse.",
    )
    data = np.asarray(knots, dtype=float)
    require(
        data.ndim == 2 and data.shape[1] == 2 and 2 <= len(data) <= 65536 and np.isfinite(data).all(),
        "Supply finite [time,value] pairs.",
    )
    x, y = data.T
    require(
        np.all(np.diff(x) > 0) and x[0] >= 0 and y.min() >= lo and y.max() <= hi,
        "Check knot order and target range.",
    )
    require(
        repeat == 1 or y[0] == y[-1], "A repeated gesture must close. Add a reset point explicitly."
    )
    lfo = target == "lfo"
    midi = target in ("cc", "bend", "pressure", "polyPressure")
    if target != "cc":
        require(controller is None, "controller only applies to CC.")
    if target != "polyPressure":
        require(pitch is None, "pitch only applies to polyPressure.")
    if lfo:
        require(unit in (None, "phase") and bpm is None and x[0] == 0 and x[-1] == 1, "Use phase 0..1.")
        require(len(x) * repeat <= 65536, "Reduce the number of repeated knots.")
        phase_knots = 1 - x if reverse else x
        phases = np.unique(np.r_[np.linspace(0, 1, 8193), phase_knots])
        grid = np.unique(np.concatenate([(i + phases) / repeat for i in range(repeat)]))
        anchors = np.unique(np.concatenate([(i + phase_knots) / repeat for i in range(repeat)]))
        require(len(anchors) == repeat * (len(x) - 1) + 1, "LFO phases are too close.")
        knot_indices = np.searchsorted(grid, anchors)
    else:
        if unit == "ms":
            require(
                bpm is not None and math.isfinite(bpm) and bpm > 0, "Milliseconds need a fixed bpm."
            )
            x = x * (960 * bpm / 60000)
        else:
            require(
                bpm is None and unit in (None, "ticks", "beats"), "Use ticks, beats or ms with bpm."
            )
            x = x * (960 if unit == "beats" else 1)
        x = np.rint(x)
        require(np.all(np.diff(x) > 0), "Multiple knots landed on one tick.")
        require(midi or x[0] == 0, "A full Logic automation lane must start at tick 0.")
        end = x[0] + (x[-1] - x[0]) * repeat
        require(end <= 380000000 and end - x[0] <= 500000, "Split long curves into local sections.")
        grid = np.arange(x[0], end + 1)
    # Reverse the entire gesture, including its curvature.
    length = x[-1] - x[0]
    local = (grid - x[0]) * (repeat if lfo else 1) % length
    local[-1] = length
    if reverse:
        local = length - local
    if not lfo:
        knot_indices = np.flatnonzero(np.isin(x[0] + local, x))
    values = np.clip(evaluate(x, y, x[0] + local, shape, handles), lo, hi)
    ordered = y[::-1] if reverse else y
    values[knot_indices] = np.r_[np.tile(ordered[:-1], repeat), ordered[-1]]
    if midi:
        require(type(channel) is int and 1 <= channel <= 16, "Use MIDI channel 1..16.")
        fields = {"type": target, "channel": channel}
        if target == "cc":
            require(
                type(controller) is int and 0 <= controller < 120, "Use a controller number below 120."
            )
            fields["controller"] = controller
        if target == "polyPressure":
            require(type(pitch) is int and 0 <= pitch <= 127, "Poly pressure needs a pitch.")
            fields["pitch"] = pitch
        # A MIDI receiver holds a value until the next event. A two-point
        # linear fit would turn an entire bend into a single late jump.
        indices = [0]
        held = round(float(values[0]))
        maximum = 0.0
        # Keep explicit switch points and small intentional gestures even
        # when the tolerance is as large as the change in controller value.
        at_knot = np.zeros(len(grid), dtype=bool)
        at_knot[knot_indices] = True
        for i, v in enumerate(values):
            if abs(v - held) > tol or i == len(values) - 1 or (at_knot[i] and round(float(v)) != held):
                held = round(float(v))
                if i:
                    indices.append(i)
                require(
                    len(indices) <= budget,
                    "MIDI budget exceeded. Raise tolerance or shorten the gesture.",
                )
            maximum = max(maximum, abs(float(v) - held))
        output = {
            "events": [dict(fields, tick=int(grid[i]), value=round(float(values[i]))) for i in indices]
        }
    else:
        indices, maximum = simplify(grid, values, tol, budget, target == "volume", knot_indices)
        if lfo:
            output = {"points": [{"x": float(grid[i]), "value": float(values[i])} for i in indices]}
        else:
            output = {"points": [{"tick": int(grid[i]), "value": float(values[i])} for i in indices]}
    ok = maximum <= tol + 1e-10
    return {
        "target": target,
        "count": len(indices),
        "maxGridError": maximum,
        "withinTolerance": ok,
        **(output if ok else {}),
    }


if __name__ == "__main__":
    try:
        print(json.dumps(design(**json.load(sys.stdin)), allow_nan=False, separators=(",", ":")))
    except (ValueError, TypeError, OverflowError) as exc:
        sys.exit(str(exc))
