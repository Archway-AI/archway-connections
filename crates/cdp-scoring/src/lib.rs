// SPDX-License-Identifier: Apache-2.0

mod clv;
mod lift;

pub use clv::{
    ClvFeatures, ClvScore, MAX_CALIBRATION_ROWS, Model, calibrate, calibrate_from_sample,
    calibration_sample, score_clv_bgnbd_batch,
};
pub use lift::{
    AdvancedHoldoutLift, AdvancedLiftOptions, ArmStats, CupedCovariates, CupedLift, HoldoutLift,
    SequentialInference, SrmCheck, compute_advanced_holdout_lift, compute_holdout_lift,
    compute_srm,
};

#[cfg(any(test, target_arch = "wasm32"))]
mod wasm;

fn bounded_positive(value: f64, max: f64) -> f64 {
    if value.is_finite() && value > 0. {
        value.min(max)
    } else {
        0.
    }
}

#[derive(Clone, Copy)]
pub struct RfmFeatures {
    pub recency_days: f64,
    pub frequency_count: f64,
    pub monetary_net: f64,
}

impl RfmFeatures {
    // Adding zero folds -0 into +0, so sorting and equality agree on every key.
    fn recency_key(self) -> f64 {
        let days = self.recency_days;
        if days.is_finite() && days >= 0. && bounded_positive(self.frequency_count, 1e6) > 0. {
            -days + 0.
        } else {
            f64::NEG_INFINITY
        }
    }

    fn frequency_key(self) -> f64 {
        bounded_positive(self.frequency_count, 1e6).floor()
    }

    fn monetary_key(self) -> f64 {
        if self.monetary_net.is_finite() {
            self.monetary_net + 0.
        } else {
            0.
        }
    }
}

#[repr(u8)]
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum RfmSegment {
    Champions,
    Loyal,
    PotentialLoyalist,
    AtRisk,
    Hibernating,
    New,
}

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub struct RfmScore {
    pub recency: u8,
    pub frequency: u8,
    pub monetary: u8,
    pub segment: RfmSegment,
}

/// Unweighted observations for one RFM key. Pages append without merging prior observations.
#[derive(Clone, Default)]
pub struct RankSketch {
    values: Vec<f64>,
}

impl RankSketch {
    pub fn push(&mut self, keys: &mut [f64]) {
        keys.sort_unstable_by(f64::total_cmp);
        self.values.extend_from_slice(keys);
    }

    /// Exact midrank on the observations so far, even between pushes.
    pub fn quintile(&self, value: f64) -> u8 {
        let mut rank = 0u64;
        for &key in &self.values {
            rank += u64::from(key < value) + u64::from(key <= value);
        }
        1 + (5 * rank / (2 * self.values.len().max(1) as u64)).min(4) as u8
    }

    fn seal(mut self) -> Quintiles {
        self.values.sort_unstable_by(f64::total_cmp);
        let n = self.values.len();
        // Each fifth starts either at its boundary value or just above it.
        // The midrank puts the entire tie on the same side, even across several fifths.
        Quintiles(std::array::from_fn(|i| {
            if n == 0 {
                return f64::INFINITY;
            }
            let value = self.values[((i + 1) * n).div_ceil(5) - 1];
            if self.quintile(value) > (i + 1) as u8 {
                value
            } else {
                value.next_up()
            }
        }))
    }
}

#[derive(Clone)]
struct Quintiles([f64; 4]);

impl Quintiles {
    fn quintile(&self, value: f64) -> u8 {
        1 + self.0.iter().filter(|&&cut| value >= cut).count() as u8
    }
}

#[test]
fn sealed_ranks_preserve_midpoints_and_gaps() {
    let mut ranks = RankSketch::default();
    for n in 0..100 {
        let cuts = ranks.clone().seal();
        for value in [f64::NEG_INFINITY, -3., -0., 1., 2., 5., f64::MAX] {
            for probe in [value.next_down(), value, value.next_up()] {
                if probe != f64::INFINITY {
                    assert_eq!(cuts.quintile(probe), ranks.quintile(probe));
                }
            }
        }
        ranks.push(&mut [if n % 3 == 0 {
            f64::NEG_INFINITY
        } else {
            (n % 8) as f64 - 3.
        }]);
    }
}

fn segment(count: f64, r: u8, f: u8, m: u8) -> RfmSegment {
    match (count, r, f, m) {
        (x, _, _, _) if x <= 1. => RfmSegment::New,
        (_, 4..=5, 4..=5, 4..=5) => RfmSegment::Champions,
        (_, 3..=5, 4..=5, _) => RfmSegment::Loyal,
        (_, 4..=5, _, _) => RfmSegment::PotentialLoyalist,
        (_, 1..=2, 3..=5, _) => RfmSegment::AtRisk,
        (_, 1..=2, _, _) => RfmSegment::Hibernating,
        _ => RfmSegment::PotentialLoyalist,
    }
}

#[derive(Clone, Default)]
pub struct RfmRanks {
    recency: RankSketch,
    frequency: RankSketch,
    monetary: RankSketch,
}

impl RfmRanks {
    pub fn push(&mut self, rows: &[RfmFeatures]) {
        for &row in rows {
            self.push_row(row);
        }
    }

    fn push_row(&mut self, row: RfmFeatures) {
        self.recency.values.push(row.recency_key());
        self.frequency.values.push(row.frequency_key());
        self.monetary.values.push(row.monetary_key());
    }

    fn seal(self) -> RfmQuintiles {
        RfmQuintiles {
            recency: self.recency.seal(),
            frequency: self.frequency.seal(),
            monetary: self.monetary.seal(),
        }
    }
}

#[derive(Clone)]
struct RfmQuintiles {
    recency: Quintiles,
    frequency: Quintiles,
    monetary: Quintiles,
}

impl RfmQuintiles {
    fn score(&self, row: RfmFeatures) -> RfmScore {
        let (r, f, m) = (
            self.recency.quintile(row.recency_key()),
            self.frequency.quintile(row.frequency_key()),
            self.monetary.quintile(row.monetary_key()),
        );
        RfmScore {
            recency: r,
            frequency: f,
            monetary: m,
            segment: segment(row.frequency_key(), r, f, m),
        }
    }
}

// Midranks give all equal observations a common score, including all-flat cohorts.
pub fn score_rfm_batch(rows: &[RfmFeatures]) -> Vec<RfmScore> {
    let mut ranks = RfmRanks::default();
    ranks.push(rows);
    let ranks = ranks.seal();
    rows.iter().map(|&row| ranks.score(row)).collect()
}

/// Each channel is the sum of exp(-ln(2) * age_days / half_life_days) over eligible events.
#[derive(Clone, Copy, Default)]
pub struct EngagementFeatures {
    pub verified_opens: f64,
    pub human_clicks: f64,
    pub sessions: f64,
    pub purchases: f64,
}

#[repr(u8)]
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum EngagementStatus {
    Active,
    Cooling,
    SunsetCandidate,
}

#[derive(Clone, Copy)]
pub struct EngagementScore {
    pub score_0_100: f64,
    pub status: EngagementStatus,
}

impl EngagementFeatures {
    fn score(&self) -> EngagementScore {
        let weighted = 0.1 * bounded_positive(self.verified_opens, 1e6)
            + 0.3 * bounded_positive(self.human_clicks, 1e6)
            + 0.4 * bounded_positive(self.sessions, 1e6)
            + 0.8 * bounded_positive(self.purchases, 1e6);
        let score_0_100 = -100. * (-weighted).exp_m1();
        let status = if score_0_100 >= 60. {
            EngagementStatus::Active
        } else if score_0_100 >= 20. {
            EngagementStatus::Cooling
        } else {
            EngagementStatus::SunsetCandidate
        };
        EngagementScore {
            score_0_100: score_0_100 + 0.,
            status,
        }
    }
}

pub fn score_engagement_sunset_batch(rows: &[EngagementFeatures]) -> Vec<EngagementScore> {
    rows.iter().map(EngagementFeatures::score).collect()
}

#[derive(Clone, Copy)]
pub struct SendTimeScore {
    pub best_local_hour: usize,
    pub confidence_0_1: f64,
    pub distribution: [f64; 24],
}

#[derive(Clone)]
struct SendTimePrior([f64; 24]);

impl SendTimePrior {
    fn new(counts: [f64; 24]) -> Self {
        let prior = counts.map(|value| bounded_positive(value, 1e12) + 1.);
        let total: f64 = prior.iter().sum();
        Self(prior.map(|value| 12. * (value / total)))
    }

    fn score(&self, local_hours: &[f64; 24]) -> SendTimeScore {
        let counts = local_hours.map(|value| bounded_positive(value, 1e6));
        let samples: f64 = counts.iter().sum();
        let mut distribution = [0.; 24];
        let mut best_local_hour = 0;
        for h in 0..24 {
            distribution[h] = (counts[h] + self.0[h]) / (samples + 12.);
            if distribution[h] > distribution[best_local_hour] {
                best_local_hour = h;
            }
        }
        SendTimeScore {
            best_local_hour,
            confidence_0_1: samples / (samples + 12.),
            distribution,
        }
    }
}

pub fn score_send_time_affinity_batch(
    rows: &[[f64; 24]],
    prior_counts: [f64; 24],
) -> Vec<SendTimeScore> {
    let prior = SendTimePrior::new(prior_counts);
    rows.iter().map(|row| prior.score(row)).collect()
}

#[derive(Clone, Copy)]
pub struct ProfileFeatures {
    pub rfm: RfmFeatures,
    pub clv: ClvFeatures,
    pub engagement: EngagementFeatures,
    pub local_hours: [f64; 24],
}

#[derive(Clone, Copy)]
pub struct ProfileScore {
    pub rfm: RfmScore,
    pub clv: ClvScore,
    pub engagement: EngagementScore,
    pub send_time: SendTimeScore,
}

/// Pass one of chunked scoring: collects the cohort-wide statistics that every score depends on.
#[derive(Clone, Default)]
pub struct CohortBuilder {
    ranks: RfmRanks,
    prior: [f64; 24],
    fitting: Vec<ClvFeatures>,
    rows: usize,
}

/// Pass two: a frozen model and cohort statistics that score any chunk of the cohort.
#[derive(Clone)]
pub struct Cohort {
    ranks: RfmQuintiles,
    prior: SendTimePrior,
    pub model: Model,
    pub rows: usize,
    pub fitting_rows: usize,
    pub calibration_rows: usize,
}

impl CohortBuilder {
    pub fn rows(&self) -> usize {
        self.rows
    }

    pub fn push(&mut self, rows: &[ProfileFeatures]) {
        for row in rows {
            self.ranks.push_row(row.rfm);
            for (sum, &events) in self.prior.iter_mut().zip(&row.local_hours) {
                *sum += bounded_positive(events, 1e6);
            }
            if row.rfm.frequency_count >= 1. {
                self.fitting.push(row.clv);
            }
        }
        self.rows += rows.len();
    }

    /// Fits the model once on the whole fitting cohort, or on its stratified sample above
    /// `MAX_CALIBRATION_ROWS`. A supplied model is normalized instead.
    pub fn finish(self, model: Option<Model>) -> Cohort {
        let calibration_rows = self.fitting.len().min(MAX_CALIBRATION_ROWS);
        let model = match model {
            Some(model) => model.normalized(),
            None => calibrate_from_sample(&self.fitting),
        };
        Cohort {
            ranks: self.ranks.seal(),
            prior: SendTimePrior::new(self.prior),
            model,
            rows: self.rows,
            fitting_rows: self.fitting.len(),
            calibration_rows,
        }
    }
}

impl Cohort {
    fn from_batch(rows: &[ProfileFeatures], model: Option<Model>) -> Self {
        let mut builder = CohortBuilder::default();
        builder.push(rows);
        builder.finish(model)
    }

    pub fn score(&self, rows: &[ProfileFeatures]) -> Vec<ProfileScore> {
        self.iter_scores(rows, None).collect()
    }

    fn iter_scores(
        &self,
        rows: &[ProfileFeatures],
        cache: Option<&mut clv::ForecastCache>,
    ) -> impl Iterator<Item = ProfileScore> {
        let clv = clv::score_page(
            &rows.iter().map(|r| r.clv).collect::<Vec<_>>(),
            self.model,
            cache,
        );
        rows.iter().zip(clv).map(|(row, clv)| ProfileScore {
            rfm: self.ranks.score(row.rfm),
            clv,
            engagement: row.engagement.score(),
            send_time: self.prior.score(&row.local_hours),
        })
    }
}

/// Scores one batch as a whole cohort: the single-chunk case of `CohortBuilder` and `Cohort`.
pub fn score_profiles(
    rows: &[ProfileFeatures],
    model: Option<Model>,
) -> (Model, Vec<ProfileScore>) {
    let cohort = Cohort::from_batch(rows, model);
    (cohort.model, cohort.score(rows))
}
