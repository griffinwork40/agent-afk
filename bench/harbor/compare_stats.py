"""Stdlib-only paired statistics for compare.py (no scipy, results never depend on it)."""

from __future__ import annotations

import math
import random
from fractions import Fraction


def mcnemar_exact_p(n10: int, n01: int) -> float:
    """Exact two-sided McNemar p-value: binomial test of min(n10, n01) on n10+n01, p=0.5.

    Doubles the smaller tail and caps at 1.0, so the result always lies in [0, 1].
    With no discordant pairs there is no evidence either way and p is 1.0.
    """
    n = n10 + n01
    if n == 0:
        return 1.0
    k = min(n10, n01)
    tail = Fraction(sum(math.comb(n, i) for i in range(k + 1)), 2 ** n)
    return float(min(Fraction(1), 2 * tail))


def sign_flip_p(diffs: list[Fraction]) -> float:
    """Exact two-sided sign-flip (paired permutation) p-value for the mean of *diffs*.

    Under H0 each task-level difference is symmetric about zero, so every sign
    assignment is equally likely. The diffs are rational (pass fractions), so they
    are scaled to integers and the null distribution of the sum is enumerated
    exactly by convolution: exact for any number of tasks, no Monte Carlo.
    p = P(|S| >= |observed S|).
    """
    if not diffs:
        return 1.0
    fracs = [Fraction(d) for d in diffs]
    scale = 1
    for f in fracs:
        scale = scale * f.denominator // math.gcd(scale, f.denominator)
    ints = [int(f * scale) for f in fracs]
    dist = {0: 1}
    for v in ints:
        nxt: dict[int, int] = {}
        for s, c in dist.items():
            for t in (s + v, s - v):
                nxt[t] = nxt.get(t, 0) + c
        dist = nxt
    observed = abs(sum(ints))
    extreme = sum(c for s, c in dist.items() if abs(s) >= observed)
    return float(Fraction(extreme, 2 ** len(ints)))


def bootstrap_ci(diffs: list[float], resamples: int = 10_000, seed: int = 0,
                 level: float = 0.95) -> tuple[float, float]:
    """Percentile CI for the mean of paired task-level *diffs*, resampling tasks.

    Seeded with a private random.Random so results are reproducible. Percentile
    bootstrap intervals under-cover with few tasks; treat them as descriptive.
    """
    n = len(diffs)
    if n == 0:
        return (math.nan, math.nan)
    rng = random.Random(seed)
    means = sorted(sum(diffs[rng.randrange(n)] for _ in range(n)) / n
                   for _ in range(resamples))
    alpha = (1 - level) / 2
    lo = means[max(0, math.floor(alpha * resamples))]
    hi = means[min(resamples - 1, math.ceil((1 - alpha) * resamples) - 1)]
    return (lo, hi)


def paired_effect(base: list[Fraction], arm: list[Fraction], resamples: int,
                  seed: int) -> dict:
    """Mean of (arm - base) per-task pass fractions, in percentage points, with CI and p."""
    diffs = [a - b for a, b in zip(arm, base)]
    if not diffs:
        return dict(n_tasks=0, effect_pp=None, ci95_pp=None, sign_flip_p=None)
    floats = [float(d) for d in diffs]
    lo, hi = bootstrap_ci(floats, resamples, seed)
    return dict(n_tasks=len(diffs), effect_pp=100 * sum(floats) / len(floats),
                ci95_pp=[100 * lo, 100 * hi], sign_flip_p=sign_flip_p(diffs))


def nearest_rank(values: list[float], q: float) -> float | None:
    """Nearest-rank quantile (q in (0, 1]); None for an empty list."""
    if not values:
        return None
    ordered = sorted(values)
    return ordered[max(0, math.ceil(q * len(ordered)) - 1)]
