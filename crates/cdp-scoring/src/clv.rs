// SPDX-License-Identifier: Apache-2.0

use super::bounded_positive;
use std::collections::BTreeMap;

#[derive(Clone, Copy)]
pub struct ClvFeatures {
    /// Repeat purchases, excluding the first purchase.
    pub frequency: f64,
    /// Days from the first purchase to the last purchase.
    pub recency: f64,
    /// Days from the first purchase to the observation cutoff.
    pub age: f64,
    /// Mean spend across repeat purchases in the supplied monetary unit.
    pub monetary_avg: f64,
}

impl ClvFeatures {
    fn normalized(self) -> Self {
        let age = bounded_positive(self.age, 36525.);
        Self {
            frequency: if self.frequency <= 1e6 {
                bounded_positive(self.frequency, 1e6).floor()
            } else {
                0.
            },
            recency: bounded_positive(self.recency, age),
            age,
            monetary_avg: bounded_positive(self.monetary_avg, 1e12),
        }
    }
}

#[derive(Clone, Copy, Debug, PartialEq)]
pub struct Model {
    pub r: f64,
    pub alpha: f64,
    pub a: f64,
    pub b: f64,
    pub p: f64,
    pub q: f64,
    pub gamma: f64,
}

impl Default for Model {
    fn default() -> Self {
        Self {
            r: 0.8,
            alpha: 45.,
            a: 1.5,
            b: 3.,
            p: 4.,
            q: 3.,
            gamma: 0.,
        }
    }
}

impl Model {
    pub fn normalized(self) -> Self {
        let d = Self::default();
        Self::from_array(std::array::from_fn(|i| {
            let value = self.as_array()[i];
            let (lo, hi) = LIMITS[i];
            if value.is_finite() && value >= lo && value <= hi {
                value
            } else {
                d.as_array()[i]
            }
        }))
    }

    pub fn as_array(self) -> [f64; 7] {
        [
            self.r, self.alpha, self.a, self.b, self.p, self.q, self.gamma,
        ]
    }

    pub fn from_array([r, alpha, a, b, p, q, gamma]: [f64; 7]) -> Self {
        Self {
            r,
            alpha,
            a,
            b,
            p,
            q,
            gamma,
        }
    }
}

const LIMITS: [(f64, f64); 7] = [
    (0.25, 128.),
    (0.25, 36525.),
    (0.25, 128.),
    (0.25, 128.),
    (0.25, 128.),
    (1.25, 128.),
    (0., 1e12),
];

#[derive(Clone, Copy, Debug)]
pub struct ClvScore {
    pub p_alive: f64,
    pub predicted_orders_90d: f64,
    pub predicted_clv_365d: f64,
    /// Gamma-Gamma expected spend per order. It does not depend on `p_alive` or the order forecast.
    pub predicted_aov: f64,
    /// Mean delay conditional on still being active; None for a divergent mean.
    pub expected_next_order_days: Option<f64>,
}

fn dropout_intercept(x: f64, m: Model) -> f64 {
    m.a.ln() - (m.b + x - 1.).ln()
}

fn log_time_ratio(recency: f64, age: f64, alpha: f64) -> f64 {
    ((age - recency) / (alpha + recency)).ln_1p()
}

fn softplus(x: f64) -> f64 {
    x.max(0.) + (-x.abs()).exp().ln_1p()
}

pub fn score_clv_bgnbd_batch(rows: &[ClvFeatures], model: Model) -> Vec<ClvScore> {
    score_page(rows, model, None)
}

// Only a calibrated session can share forecasts. The limit covers five
// purchase frequencies over a year without growing with unique timestamps.
const MAX_FORECASTS: usize = 2_048;
// 32 grids of 1,024 (probability, weight) pairs retain at most 512 KiB of nodes.
const MAX_GRIDS: usize = 32;

type ForecastKey = (u64, u64);

#[derive(Default)]
pub(super) struct ForecastCache {
    pairs: ForecastPairs,
    grids: Vec<(u64, Grid)>,
}

#[derive(Default)]
struct ForecastPairs {
    entries: BTreeMap<ForecastKey, ([f64; 2], bool)>,
    misses: Vec<ForecastKey>,
}

impl ForecastPairs {
    fn lookup(&mut self, row: ClvFeatures) -> Option<[f64; 2]> {
        let (forecast, used) = self.entries.get_mut(&forecast_key(row))?;
        *used = true;
        Some(*forecast)
    }

    fn store(&mut self, row: ClvFeatures, forecast: [f64; 2]) {
        let key = forecast_key(row);
        if self.entries.len() == MAX_FORECASTS {
            // Page grouping already reduced each distinct pair to one miss.
            // Reclaim one cold slot per recurring miss, never for a one-off scan.
            self.misses.push(key);
            if self.misses.len() < MAX_FORECASTS {
                return;
            }
            self.misses.sort_unstable();
            let mut needed = self
                .misses
                .chunk_by(|a, b| a == b)
                .filter(|group| group.len() > 1)
                .count();
            self.misses.clear();
            self.entries.retain(|_, (_, used)| {
                if std::mem::take(used) || needed == 0 {
                    return true;
                }
                needed -= 1;
                false
            });
        }
        if self.entries.len() < MAX_FORECASTS {
            self.entries.insert(key, (forecast, false));
        }
    }
}

fn forecast_key(row: ClvFeatures) -> ForecastKey {
    (row.frequency.to_bits(), row.age.to_bits())
}

pub(super) fn score_page(
    rows: &[ClvFeatures],
    model: Model,
    cache: Option<&mut ForecastCache>,
) -> Vec<ClvScore> {
    let m = model.normalized();
    let normalized: Vec<_> = rows.iter().map(|row| row.normalized()).collect();
    let forecasts = Quadrature::default().forecast(&normalized, m, cache);
    normalized
        .into_iter()
        .zip(forecasts)
        .map(|(row, [orders_90d, orders_365d])| {
            let ClvFeatures {
                frequency: x,
                recency,
                age,
                monetary_avg,
            } = row;
            let shape = m.r + x;
            let rate = m.alpha + age;
            let p_alive = if x == 0. {
                1.
            } else {
                (-softplus(dropout_intercept(x, m) + shape * log_time_ratio(recency, age, m.alpha)))
                    .exp()
            };
            let observed = if monetary_avg > 0. { x } else { 0. };
            let spend = m.p * (m.gamma + observed * monetary_avg) / (m.p * observed + m.q - 1.);
            ClvScore {
                p_alive,
                predicted_orders_90d: p_alive * orders_90d,
                predicted_clv_365d: p_alive * orders_365d * spend,
                predicted_aov: spend,
                expected_next_order_days: if shape > 1. {
                    Some(rate / (shape - 1.))
                } else {
                    None
                },
            }
        })
        .collect()
}

#[derive(Default)]
struct Grid {
    nodes: Vec<(f64, f64)>,
    denominator: f64,
    prefix_len: usize,
    prefix_sum_bound: f64,
    suffix_len: usize,
    suffix_term_bound: f64,
}

#[derive(Default)]
struct Quadrature {
    scratch: Grid,
    #[cfg(test)]
    grids: usize,
    #[cfg(test)]
    integrations: usize,
}

impl Quadrature {
    fn forecast(
        &mut self,
        rows: &[ClvFeatures],
        model: Model,
        cache: Option<&mut ForecastCache>,
    ) -> Vec<[f64; 2]> {
        let (mut pairs, mut grids) = match cache {
            Some(saved) => (Some(&mut saved.pairs), Some(&mut saved.grids)),
            None => (None, None),
        };
        let mut forecasts = vec![[0.; 2]; rows.len()];
        let mut order: Vec<_> = (0..rows.len()).collect();
        if let Some(saved) = pairs.as_deref_mut() {
            order.retain(|&i| {
                if let Some(pair) = saved.lookup(rows[i]) {
                    forecasts[i] = pair;
                    return false;
                }
                true
            });
        }
        order.sort_unstable_by(|&i, &j| {
            rows[i]
                .frequency
                .total_cmp(&rows[j].frequency)
                .then_with(|| rows[i].age.total_cmp(&rows[j].age))
        });
        for group in order.chunk_by(|&i, &j| rows[i].frequency == rows[j].frequency) {
            let frequency = rows[group[0]].frequency;
            let key = frequency.to_bits();
            let saved = grids
                .as_deref()
                .and_then(|entries| entries.iter().find(|(k, _)| *k == key));
            let grid = if let Some((_, grid)) = saved {
                grid
            } else {
                self.scratch.prepare(model.a, model.b + frequency);
                #[cfg(test)]
                {
                    self.grids += 1;
                }
                &self.scratch
            };
            for same_age in group.chunk_by(|&i, &j| rows[i].age == rows[j].age) {
                let rate = model.alpha + rows[same_age[0]].age;
                let expected = grid.integrate(model.r + frequency, rate);
                #[cfg(test)]
                {
                    self.integrations += 1;
                }
                if let Some(saved) = pairs.as_deref_mut() {
                    saved.store(rows[same_age[0]], expected);
                }
                for &i in same_age {
                    forecasts[i] = expected;
                }
            }
            if saved.is_none()
                && let Some(entries) = grids.as_deref_mut()
                && entries.len() < MAX_GRIDS
            {
                entries.push((key, std::mem::take(&mut self.scratch)));
            }
        }
        forecasts
    }
}

impl Grid {
    // Logit-space Gauss-Legendre quadrature avoids the a=1 singularity.
    fn prepare(&mut self, a: f64, b: f64) {
        const NODES: [f64; 8] = [
            -0.9602898564975363,
            -0.7966664774136267,
            -0.525532409916329,
            -0.1834346424956498,
            0.1834346424956498,
            0.525532409916329,
            0.7966664774136267,
            0.9602898564975363,
        ];
        const WEIGHTS: [f64; 8] = [
            0.1012285362903763,
            0.2223810344533745,
            0.3137066458778873,
            0.362683783378362,
            0.362683783378362,
            0.3137066458778873,
            0.2223810344533745,
            0.1012285362903763,
        ];
        const PANELS: usize = 64;
        let mode = a.ln() - b.ln();
        let log_density = |s: f64| -a * softplus(-s) - b * softplus(s);
        let peak = log_density(mode);
        let width = 6. * (1. / a.sqrt() + 1. / b.sqrt());
        let low = mode - 42. / a - width;
        let high = mode + 42. / b + width;
        self.nodes.clear();
        self.nodes.reserve(2 * PANELS * NODES.len());
        self.denominator = 0.;
        for (left, right) in [(low, mode), (mode, high)] {
            let half = (right - left) / (2. * PANELS as f64);
            for j in 0..PANELS {
                let mid = left + (2 * j + 1) as f64 * half;
                for (node, w) in NODES.into_iter().zip(WEIGHTS) {
                    let s = mid + node * half;
                    let weight = w * half * (log_density(s) - peak).exp();
                    if weight == 0. {
                        continue;
                    }
                    // The normalized model bounds s above -208, so p stays strictly positive.
                    let p = (-softplus(-s)).exp();
                    self.denominator += weight;
                    self.nodes.push((p, weight));
                }
            }
        }
        self.prepare_bounds();
    }

    fn prepare_bounds(&mut self) {
        // Both horizons have nonnegative terms bounded by weight * (1 / p),
        // since -expm1(-x) <= 1 for x >= 0. Preserve the division order.
        // These cutoffs only choose how many nodes to try skipping. A prefix
        // must disappear as a whole, a suffix only one term at a time.
        let scale = self.denominator * f64::EPSILON;
        self.prefix_len = 0;
        self.prefix_sum_bound = 0.;
        for &(p, weight) in &self.nodes {
            let bound = self.prefix_sum_bound + weight * (1. / p);
            if bound > scale / 2048. {
                break;
            }
            self.prefix_len += 1;
            self.prefix_sum_bound = bound;
        }
        self.suffix_len = 0;
        self.suffix_term_bound = 0.;
        for &(p, weight) in self.nodes[self.prefix_len..].iter().rev() {
            let bound = weight * (1. / p);
            if bound > scale / 16. {
                break;
            }
            self.suffix_len += 1;
            self.suffix_term_bound = self.suffix_term_bound.max(bound);
        }
    }

    fn integrate(&self, shape: f64, rate: f64) -> [f64; 2] {
        let horizons = [90. / rate, 365. / rate];
        // At low activity even the first-order 90-day forecast falls below
        // 1/8. The suffix cutoff (epsilon / 16) then risks a full replay.
        if shape * horizons[0] < 0.125 {
            let (sum, _) = Self::accumulate(&self.nodes, shape, horizons, [0.; 2], [0.; 2]);
            return sum.map(|sum| sum / self.denominator);
        }
        let end = self.nodes.len() - self.suffix_len;
        let (mut sum, upper) = Self::accumulate(
            &self.nodes[self.prefix_len..end],
            shape,
            horizons,
            [0.; 2],
            [self.prefix_sum_bound; 2],
        );
        // Floating addition is monotone. If the two endpoints agree, every
        // possible prefix rounds to the same sum after these additions.
        if sum != upper {
            sum = Self::accumulate(&self.nodes[..end], shape, horizons, [0.; 2], [0.; 2]).0;
        }
        // If the largest remaining term rounds away, so does each successor.
        if sum.iter().any(|&x| x + self.suffix_term_bound != x) {
            sum = Self::accumulate(&self.nodes[end..], shape, horizons, sum, sum).0;
        }
        sum.map(|sum| sum / self.denominator)
    }

    fn accumulate(
        nodes: &[(f64, f64)],
        shape: f64,
        horizons: [f64; 2],
        mut sum: [f64; 2],
        mut upper: [f64; 2],
    ) -> ([f64; 2], [f64; 2]) {
        let mut add = |(p, weight): (f64, f64), orders: [f64; 2]| {
            for i in 0..2 {
                let term = weight * (orders[i] / p);
                sum[i] += term;
                upper[i] += term;
            }
        };
        // Stage independent logarithms and exponentials together, but add each
        // contribution in the original order to keep forecast rounding unchanged.
        let (blocks, tail) = nodes.as_chunks::<8>();
        for block in blocks {
            let logs = block.map(|(p, _)| horizons.map(|t| (p * t).ln_1p()));
            let numerators = logs.map(|row| row.map(|log| -(-shape * log).exp_m1()));
            for (&node, orders) in block.iter().zip(numerators) {
                add(node, orders);
            }
        }
        for &(p, weight) in tail {
            add(
                (p, weight),
                horizons.map(|t| -(-shape * (p * t).ln_1p()).exp_m1()),
            );
        }
        (sum, upper)
    }
}

pub(crate) fn log_gamma(x: f64) -> f64 {
    const COEFFICIENTS: [f64; 8] = [
        676.5203681218851,
        -1259.1392167224028,
        771.3234287776531,
        -176.6150291621406,
        12.507343278686905,
        -0.13857109526572012,
        9.984369578019572e-6,
        1.5056327351493116e-7,
    ];
    let z = x - 1.;
    let sum = COEFFICIENTS
        .iter()
        .enumerate()
        .fold(0.9999999999998099, |sum, (i, c)| {
            sum + c / (z + i as f64 + 1.)
        });
    let t = z + 7.5;
    0.9189385332046727 + (z + 0.5) * t.ln() - t + sum.ln()
}

fn log_beta(a: f64, b: f64) -> f64 {
    log_gamma(a) + log_gamma(b) - log_gamma(a + b)
}

/// Largest fitting cohort calibrated exactly. Larger cohorts calibrate on a stratified sample.
pub const MAX_CALIBRATION_ROWS: usize = 20_000;

fn calibration_order(l: &ClvFeatures, r: &ClvFeatures) -> std::cmp::Ordering {
    l.frequency
        .total_cmp(&r.frequency)
        .then(l.age.total_cmp(&r.age))
        .then(l.recency.total_cmp(&r.recency))
        .then(l.monetary_avg.total_cmp(&r.monetary_avg))
}

/// The whole cohort up to `MAX_CALIBRATION_ROWS`. Above that, row `floor(i * n / k)` of the cohort
/// sorted by frequency, age, recency and spend, for each i below k. The sample ignores row order,
/// so every chunking of one cohort calibrates the same model.
pub fn calibration_sample(rows: &[ClvFeatures]) -> Vec<ClvFeatures> {
    let mut rows: Vec<_> = rows.iter().map(|r| r.normalized()).collect();
    if rows.len() <= MAX_CALIBRATION_ROWS {
        return rows;
    }
    rows.sort_unstable_by(calibration_order);
    let (n, k) = (rows.len() as u64, MAX_CALIBRATION_ROWS as u64);
    (0..k).map(|i| rows[(i * n / k) as usize]).collect()
}

pub fn calibrate_from_sample(rows: &[ClvFeatures]) -> Model {
    if rows.len() <= MAX_CALIBRATION_ROWS {
        return calibrate(rows);
    }
    // Sampling a larger cohort already normalizes and sorts it.
    fit_sorted(&calibration_sample(rows))
}

struct PurchaseHistory<'a> {
    row: &'a ClvFeatures,
    count: usize,
    log_rate: f64,
    log_ratio: f64,
}

fn fit_transactions(rows: &[ClvFeatures], model: Model) -> Model {
    let mut histories: Vec<_> = rows
        .chunk_by(|l, r| l.frequency == r.frequency && l.age == r.age && l.recency == r.recency)
        .map(|group| PurchaseHistory {
            row: &group[0],
            count: group.len(),
            log_rate: 0.,
            log_ratio: 0.,
        })
        .collect();
    // The optimizer changes model parameters but never the frequency groups.
    let mut groups = histories
        .chunk_by_mut(|l, r| l.row.frequency == r.row.frequency)
        .collect::<Vec<_>>();
    let mut previous_alpha = None;
    optimize(model, 0..4, |m| {
        let baseline = m.r * m.alpha.ln() - log_gamma(m.r) - log_beta(m.a, m.b);
        let changed = previous_alpha.replace(m.alpha) != Some(m.alpha);
        let mut sum = 0.;
        for group in &mut groups {
            let x = group[0].row.frequency;
            let shape = m.r + x;
            let common = baseline + log_gamma(shape) + log_beta(m.a, m.b + x);
            if changed {
                for history in group.iter_mut() {
                    let row = history.row;
                    history.log_rate = (m.alpha + row.age).ln();
                    if x > 0. {
                        history.log_ratio = log_time_ratio(row.recency, row.age, m.alpha);
                    }
                }
            }
            let mut add = |history: &PurchaseHistory, loss: f64| {
                let value = common - shape * history.log_rate + loss;
                // Multiplying by count would change rounding near the optimizer's threshold.
                for _ in 0..history.count {
                    sum += value;
                }
            };
            if x == 0. {
                for history in group.iter() {
                    add(history, 0.);
                }
                continue;
            }
            // Evaluate independent softplus calls together, then accumulate in sorted order.
            let intercept = dropout_intercept(x, m);
            let dropout =
                |history: &PurchaseHistory| softplus(intercept + shape * history.log_ratio);
            let (blocks, tail) = group.as_chunks::<8>();
            for block in blocks {
                let losses = block.each_ref().map(dropout);
                for (history, loss) in block.iter().zip(losses) {
                    add(history, loss);
                }
            }
            for history in tail {
                add(history, dropout(history));
            }
        }
        sum / rows.len() as f64
    })
}

struct SpendObservation {
    frequency: f64,
    log_mean: f64,
    total: f64,
    log_rate: f64,
}

fn fit_spend(rows: &[&ClvFeatures], model: Model) -> Model {
    let mut spending: Vec<_> = rows
        .iter()
        .map(|row| SpendObservation {
            frequency: row.frequency,
            log_mean: row.monetary_avg.ln(),
            total: row.monetary_avg * row.frequency,
            log_rate: 0.,
        })
        .collect();
    let mut groups = spending
        .chunk_by_mut(|l, r| l.frequency == r.frequency)
        .collect::<Vec<_>>();
    let mut previous_gamma = None;
    optimize(model, 4..7, |m| {
        let baseline = m.q * m.gamma.ln() - log_gamma(m.q);
        let changed = previous_gamma.replace(m.gamma) != Some(m.gamma);
        let mut sum = 0.;
        for group in &mut groups {
            let x = group[0].frequency;
            let px = m.p * x;
            let common = baseline + log_gamma(px + m.q) - log_gamma(px);
            let log_frequency = px * x.ln();
            for row in group.iter_mut() {
                if changed {
                    row.log_rate = (m.gamma + row.total).ln();
                }
                sum +=
                    common + (px - 1.) * row.log_mean + log_frequency - (px + m.q) * row.log_rate;
            }
        }
        sum / rows.len() as f64
    })
}

/// Fit the BG/NBD and Gamma-Gamma likelihoods by deterministic bounded log-space search.
/// Sparse cohorts retain the transaction defaults and use a cohort monetary prior when available.
pub fn calibrate(rows: &[ClvFeatures]) -> Model {
    let mut rows: Vec<_> = rows.iter().map(|r| r.normalized()).collect();
    rows.sort_unstable_by(calibration_order);
    fit_sorted(&rows)
}

fn fit_sorted(rows: &[ClvFeatures]) -> Model {
    let mut monetary: Vec<_> = rows
        .iter()
        .filter(|r| r.frequency > 0. && r.monetary_avg > 0.)
        .collect();
    let mut m = Model::default();
    let has_repeat_spend = !monetary.is_empty();
    if !has_repeat_spend {
        monetary.extend(rows.iter().filter(|r| r.monetary_avg > 0.));
    }
    if !monetary.is_empty() {
        let mean = monetary.iter().map(|r| r.monetary_avg).sum::<f64>() / monetary.len() as f64;
        m.gamma = mean * (m.q - 1.) / m.p;
    }
    if rows.len() >= 5 && rows.iter().filter(|r| r.frequency > 0.).count() >= 2 {
        m = fit_transactions(rows, m);
    }
    if has_repeat_spend
        && monetary.len() >= 5
        && monetary
            .iter()
            .any(|r| r.monetary_avg != monetary[0].monetary_avg)
    {
        m = fit_spend(&monetary, m);
    }
    m
}

fn optimize(
    start: Model,
    dimension: std::ops::Range<usize>,
    mut likelihood: impl FnMut(Model) -> f64,
) -> Model {
    let mut parameters = start.as_array();
    let mut best = likelihood(start);
    for step in [1., 0.5, 0.25, 0.125, 0.0625, 0.03125] {
        for _ in 0..4 {
            let mut improved = false;
            for i in dimension.clone() {
                let initial = parameters[i];
                let (lo, hi) = LIMITS[i];
                for direction in [-1_f64, 1.] {
                    let mut candidate = parameters;
                    candidate[i] = (initial * (direction * step).exp()).clamp(lo, hi);
                    if candidate[i] == initial {
                        continue;
                    }
                    let score = likelihood(Model::from_array(candidate));
                    if score > best + 1e-8 {
                        parameters = candidate;
                        best = score;
                        improved = true;
                    }
                }
            }
            if !improved {
                break;
            }
        }
    }
    Model::from_array(parameters)
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn quadrature_work_scales_with_distinct_frequencies_and_exact_ages() {
        for size in [60, 600] {
            let rows: Vec<_> = (0..size)
                .map(|i| ClvFeatures {
                    frequency: [0., 1., 2., 1e6][i % 4],
                    age: [30., 30.000001, 40.][i % 3],
                    recency: (i % 30) as f64,
                    monetary_avg: i as f64,
                })
                .collect();
            let mut grid = Quadrature::default();
            let forecasts = grid.forecast(&rows, Model::default(), None);
            assert_eq!(forecasts.len(), size);
            assert_eq!(grid.grids, 4);
            assert_eq!(grid.integrations, 12);
            assert_ne!(forecasts[0], forecasts[4]);
            assert_eq!(forecasts[0], forecasts[12]);
        }
    }

    #[test]
    fn pages_skip_integrations_for_exactly_repeated_forecast_inputs() {
        let model = Model::default();
        let mut cache = ForecastCache::default();
        let mut grid = Quadrature::default();
        for page in 0..10 {
            let rows: Vec<_> = (page * 500..(page + 1) * 500)
                .map(|i| ClvFeatures {
                    frequency: (i % 5) as f64,
                    age: (45 + i % 91) as f64,
                    recency: (i % 31) as f64,
                    monetary_avg: i as f64,
                })
                .collect();
            let forecasts = grid.forecast(&rows, model, Some(&mut cache));
            // Each page covers the same 455 pairs in a different order.
            assert_eq!(
                forecasts,
                Quadrature::default().forecast(&rows, model, None)
            );
            assert_eq!(grid.integrations, 455);
            assert_eq!(grid.grids, 5);
        }
    }

    #[test]
    fn pages_with_distinct_ages_only_build_each_frequency_grid_once() {
        let mut cache = ForecastCache::default();
        let mut work = Quadrature::default();
        let model = Model::default();
        for page in 0..80 {
            let rows: Vec<_> = (page * 25..(page + 1) * 25)
                .map(|i| ClvFeatures {
                    frequency: (i % 20) as f64,
                    age: 45. + i as f64 / 2001.,
                    recency: 0.,
                    monetary_avg: 0.,
                })
                .collect();
            assert_eq!(
                work.forecast(&rows, model, Some(&mut cache)),
                Quadrature::default().forecast(&rows, model, None)
            );
        }
        assert_eq!(work.integrations, 2_000);
        assert_eq!(work.grids, 20);
    }

    #[test]
    fn normalized_keys_do_not_round_age_or_reuse_individual_scores() {
        let mut cache = ForecastCache::default();
        let model = Model::default();
        let original = ClvFeatures {
            frequency: 2.8,
            age: 60.,
            recency: 10.,
            monetary_avg: 10.,
        };
        let first = score_page(&[original], model, Some(&mut cache))[0];
        let other = ClvFeatures {
            frequency: 2.,
            recency: 59.,
            monetary_avg: 120.,
            ..original
        };
        let second = score_page(&[other], model, Some(&mut cache))[0];
        assert_eq!(cache.pairs.entries.len(), 1);
        assert_ne!(first.p_alive, second.p_alive);
        assert_ne!(first.predicted_aov, second.predicted_aov);
        let fresh = score_clv_bgnbd_batch(&[other], model)[0];
        assert_eq!(second.predicted_clv_365d, fresh.predicted_clv_365d);
        let next = ClvFeatures {
            age: other.age.next_up(),
            ..other
        };
        score_page(&[next], model, Some(&mut cache));
        assert_eq!(cache.pairs.entries.len(), 2);
    }

    #[test]
    fn a_full_cache_computes_new_pairs_without_growing() {
        let mut cache = ForecastCache::default();
        let mut grid = Quadrature::default();
        let model = Model::default();
        let input: Vec<_> = (0..=MAX_FORECASTS)
            .map(|i| ClvFeatures {
                frequency: 1.,
                age: (i + 1) as f64,
                recency: 0.,
                monetary_avg: 0.,
            })
            .collect();
        let first = grid.forecast(&input, model, Some(&mut cache));
        assert_eq!(cache.pairs.entries.len(), MAX_FORECASTS);
        let last_pair = [input[0], input[MAX_FORECASTS]];
        let next = grid.forecast(&last_pair, model, Some(&mut cache));
        assert_eq!(cache.pairs.entries.len(), MAX_FORECASTS);
        assert_eq!(grid.integrations, input.len() + 1);
        assert_eq!(next, [first[0], first[MAX_FORECASTS]]);
    }

    #[test]
    fn recurring_ages_after_a_unique_prefix_reuse_forecasts() {
        let mut cache = ForecastCache::default();
        let mut work = Quadrature::default();
        let model = Model::default();
        let row = |i: usize, age| ClvFeatures {
            frequency: (i % 5) as f64,
            age,
            recency: 0.,
            monetary_avg: 0.,
        };
        let initial: Vec<_> = (0..MAX_FORECASTS)
            .map(|i| row(i, 45. + (i + 1) as f64 / 10000.))
            .collect();
        work.forecast(&initial, model, Some(&mut cache));
        let repeating: Vec<_> = (0..455).map(|i| row(i, 45. + (i % 91) as f64)).collect();
        let expected = Quadrature::default().forecast(&repeating, model, None);
        for _ in 0..20 {
            let mut forecasts = Vec::new();
            for page in repeating.chunks(25) {
                forecasts.extend(work.forecast(page, model, Some(&mut cache)));
            }
            assert_eq!(forecasts, expected);
            assert!(cache.pairs.entries.len() <= MAX_FORECASTS);
        }
        // Allow one full sample of misses and one pass to refill the freed slots.
        let budget = initial.len() + MAX_FORECASTS + repeating.len();
        assert!(
            work.integrations <= budget,
            "{} integrations",
            work.integrations
        );
    }

    #[test]
    fn duplicates_on_one_page_do_not_displace_recurring_ages() {
        let mut cache = ForecastCache::default();
        let mut work = Quadrature::default();
        let model = Model::default();
        let rows: Vec<_> = (0..MAX_FORECASTS)
            .map(|i| ClvFeatures {
                frequency: 1.,
                age: (i + 1) as f64,
                recency: 0.,
                monetary_avg: 0.,
            })
            .collect();
        let expected = work.forecast(&rows, model, Some(&mut cache));
        let duplicate = ClvFeatures { age: 0., ..rows[0] };
        work.forecast(&vec![duplicate; MAX_FORECASTS + 1], model, Some(&mut cache));
        assert_eq!(work.forecast(&rows, model, Some(&mut cache)), expected);
        assert_eq!(work.integrations, MAX_FORECASTS + 1);
        // Crossing a miss window must still protect the active pairs.
        let other: Vec<_> = rows[..MAX_FORECASTS / 2]
            .iter()
            .map(|&row| ClvFeatures {
                frequency: 2.,
                ..row
            })
            .collect();
        for _ in 0..2 {
            work.forecast(&other, model, Some(&mut cache));
        }
        assert_eq!(work.forecast(&rows, model, Some(&mut cache)), expected);
        assert_eq!(work.integrations, MAX_FORECASTS * 2 + 1);
    }

    #[test]
    fn excess_frequencies_use_scratch_without_displacing_prepared_grids() {
        let mut cache = ForecastCache::default();
        let mut work = Quadrature::default();
        let model = Model::default();
        let frequencies = 2 * MAX_GRIDS;
        for age in [45.5, 60.5] {
            let rows: Vec<_> = (0..frequencies)
                .map(|i| ClvFeatures {
                    frequency: 1e6 - i as f64,
                    age,
                    recency: 0.,
                    monetary_avg: 0.,
                })
                .collect();
            assert_eq!(
                work.forecast(&rows, model, Some(&mut cache)),
                Quadrature::default().forecast(&rows, model, None)
            );
            assert_eq!(cache.grids.len(), MAX_GRIDS);
        }
        assert_eq!(work.grids, 2 * frequencies - MAX_GRIDS);
        assert_eq!(work.integrations, 2 * frequencies);
    }

    fn assert_scalar_forecast(grid: &Grid, shape: f64, rate: f64) {
        let expected = [90., 365.].map(|days| {
            let mut sum = 0.;
            for &(p, w) in &grid.nodes {
                let conditional = -(-shape * (p * (days / rate)).ln_1p()).exp_m1() / p;
                sum += w * conditional;
            }
            sum / grid.denominator
        });
        assert_eq!(
            grid.integrate(shape, rate).map(f64::to_bits),
            expected.map(f64::to_bits)
        );
    }

    #[test]
    fn forecasts_match_scalar_sums_for_full_and_partial_blocks() {
        let mut grid = Grid::default();
        for i in 1..=17 {
            let weight = 1. / i as f64;
            grid.nodes.push((i as f64 / 20., weight));
            grid.denominator += weight;
            assert_scalar_forecast(&grid, 3.5, 38.);
        }
    }

    #[test]
    fn skipping_grid_tails_preserves_each_bit_across_models_and_rates() {
        let mut grid = Grid::default();
        grid.prepare(19., 32.);
        assert!(grid.prefix_len > 0 && grid.suffix_len > 0);
        for (a, b) in [
            (19., 32.),
            (0.25, 0.25),
            (128., 128.),
            (1.5, 8.),
            (128., 1_000_128.),
        ] {
            grid.prepare(a, b);
            for shape in [0.25, 0.5, 3.5, 128., 1_000_128.] {
                for rate in [0.25, 38., 180., 180.01, 73050.] {
                    assert_scalar_forecast(&grid, shape, rate);
                }
            }
        }
    }

    #[test]
    fn uncertain_bounds_replay_the_skipped_nodes_in_order() {
        let grid = Grid {
            nodes: vec![(0.25, 0.25), (0.5, 0.25), (0.75, 0.5)],
            denominator: 1.,
            prefix_len: 1,
            prefix_sum_bound: 1.,
            suffix_len: 1,
            suffix_term_bound: 1.,
        };
        assert_scalar_forecast(&grid, 3.5, 38.);
    }

    #[test]
    fn mixed_batches_preserve_row_specific_survival_and_spend_across_models() {
        let rows = [
            ClvFeatures {
                frequency: 2.9,
                age: 40.25,
                recency: 1.,
                monetary_avg: 7.,
            },
            ClvFeatures {
                frequency: 1e6,
                age: 0.,
                recency: 1.,
                monetary_avg: 1e12,
            },
            ClvFeatures {
                frequency: 0.,
                age: 40.,
                recency: 0.,
                monetary_avg: 0.,
            },
            ClvFeatures {
                frequency: 2.,
                age: 40.25,
                recency: 30.,
                monetary_avg: 19.,
            },
            ClvFeatures {
                frequency: f64::NAN,
                age: f64::INFINITY,
                recency: -1.,
                monetary_avg: -1.,
            },
        ];
        for model in [
            Model::default(),
            Model {
                r: 2.,
                alpha: 15.,
                a: 1.,
                b: 1.,
                gamma: 10.,
                ..Model::default()
            },
        ] {
            let scores = score_clv_bgnbd_batch(&rows, model);
            assert_ne!(scores[0].p_alive, scores[3].p_alive);
            assert_ne!(scores[0].predicted_aov, scores[3].predicted_aov);
            for (row, actual) in rows.iter().zip(&scores) {
                let single = score_clv_bgnbd_batch(std::slice::from_ref(row), model)[0];
                assert_eq!(actual.predicted_orders_90d, single.predicted_orders_90d);
                assert_eq!(actual.predicted_clv_365d, single.predicted_clv_365d);
            }
        }
    }
}
