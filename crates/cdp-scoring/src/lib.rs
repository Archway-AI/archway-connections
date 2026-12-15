// SPDX-License-Identifier: Apache-2.0

mod clv;

pub use clv::{ClvFeatures, ClvScore, Model, calibrate, score_clv_bgnbd_batch};

#[cfg(target_arch = "wasm32")]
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

// Midranks give all equal observations a common score, including all-flat cohorts.
fn quintiles(values: &[f64]) -> Vec<u8> {
    let mut ordered: Vec<_> = (0..values.len()).collect();
    ordered.sort_unstable_by(|&i, &j| values[i].total_cmp(&values[j]));
    let mut result = vec![0; values.len()];
    let mut start = 0;
    while start < ordered.len() {
        let mut end = start + 1;
        while end < ordered.len() && values[ordered[start]] == values[ordered[end]] {
            end += 1;
        }
        let score = 1 + (5 * (start + end) / (2 * ordered.len())) as u8;
        for &index in &ordered[start..end] {
            result[index] = score;
        }
        start = end;
    }
    result
}

pub fn score_rfm_batch(rows: &[RfmFeatures]) -> Vec<RfmScore> {
    let recency = quintiles(
        &rows
            .iter()
            .map(|r| {
                let days = r.recency_days;
                if days.is_finite() && days >= 0. && bounded_positive(r.frequency_count, 1e6) > 0. {
                    -days
                } else {
                    f64::NEG_INFINITY
                }
            })
            .collect::<Vec<_>>(),
    );
    let counts: Vec<_> = rows
        .iter()
        .map(|r| bounded_positive(r.frequency_count, 1e6).floor())
        .collect();
    let frequency = quintiles(&counts);
    let monetary = quintiles(
        &rows
            .iter()
            .map(|r| {
                if r.monetary_net.is_finite() {
                    r.monetary_net + 0.
                } else {
                    0.
                }
            })
            .collect::<Vec<_>>(),
    );

    counts
        .into_iter()
        .zip(recency)
        .zip(frequency)
        .zip(monetary)
        .map(|(((count, r), f), m)| {
            let segment = match (count, r, f, m) {
                (x, _, _, _) if x <= 1. => RfmSegment::New,
                (_, 4..=5, 4..=5, 4..=5) => RfmSegment::Champions,
                (_, 3..=5, 4..=5, _) => RfmSegment::Loyal,
                (_, 4..=5, _, _) => RfmSegment::PotentialLoyalist,
                (_, 1..=2, 3..=5, _) => RfmSegment::AtRisk,
                (_, 1..=2, _, _) => RfmSegment::Hibernating,
                _ => RfmSegment::PotentialLoyalist,
            };
            RfmScore {
                recency: r,
                frequency: f,
                monetary: m,
                segment,
            }
        })
        .collect()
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

pub fn score_engagement_sunset_batch(rows: &[EngagementFeatures]) -> Vec<EngagementScore> {
    rows.iter()
        .map(|row| {
            let weighted = 0.1 * bounded_positive(row.verified_opens, 1e6)
                + 0.3 * bounded_positive(row.human_clicks, 1e6)
                + 0.4 * bounded_positive(row.sessions, 1e6)
                + 0.8 * bounded_positive(row.purchases, 1e6);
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
        })
        .collect()
}

#[derive(Clone, Copy)]
pub struct SendTimeScore {
    pub best_local_hour: usize,
    pub confidence_0_1: f64,
    pub distribution: [f64; 24],
}

pub fn score_send_time_affinity_batch(
    rows: &[[f64; 24]],
    prior_counts: [f64; 24],
) -> Vec<SendTimeScore> {
    let prior = prior_counts.map(|value| bounded_positive(value, 1e12) + 1.);
    let prior_total: f64 = prior.iter().sum();
    rows.iter()
        .map(|row| {
            let counts = row.map(|value| bounded_positive(value, 1e6));
            let samples: f64 = counts.iter().sum();
            let mut distribution = [0.; 24];
            let mut best_local_hour = 0;
            for h in 0..24 {
                distribution[h] = (counts[h] + 12. * (prior[h] / prior_total)) / (samples + 12.);
                if distribution[h] > distribution[best_local_hour] {
                    best_local_hour = h;
                }
            }
            SendTimeScore {
                best_local_hour,
                confidence_0_1: samples / (samples + 12.),
                distribution,
            }
        })
        .collect()
}
