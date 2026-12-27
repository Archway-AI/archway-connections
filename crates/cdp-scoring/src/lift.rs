// SPDX-License-Identifier: Apache-2.0

use super::bounded_positive;
use crate::clv::log_gamma;

/// One experiment arm: profiles, profiles with positive net revenue, the arm's net revenue, and
/// the sample variance of net revenue per profile (zero for profiles without revenue included).
#[derive(Clone, Copy, Debug, Default)]
pub struct ArmStats {
    pub profiles: f64,
    pub converters: f64,
    pub net_revenue: f64,
    pub net_revenue_variance: f64,
}

impl ArmStats {
    fn normalized(self) -> Self {
        let profiles = bounded_positive(self.profiles, 1e12).floor();
        Self {
            profiles,
            converters: bounded_positive(self.converters, profiles).floor(),
            net_revenue: if self.net_revenue.is_finite() {
                self.net_revenue
            } else {
                0.
            },
            net_revenue_variance: bounded_positive(self.net_revenue_variance, f64::MAX),
        }
    }
}

/// Treatment minus holdout. Each `Option` is `None` when the arms cannot define the value.
#[derive(Clone, Copy, Debug, PartialEq)]
pub struct HoldoutLift {
    pub treatment_conversion_rate: Option<f64>,
    pub holdout_conversion_rate: Option<f64>,
    pub conversion_lift: Option<f64>,
    pub conversion_relative_lift_pct: Option<f64>,
    pub conversion_ci95: Option<(f64, f64)>,
    pub conversion_z: Option<f64>,
    pub conversion_p_value: Option<f64>,
    pub conversion_significant: bool,
    pub treatment_revenue_per_user: Option<f64>,
    pub holdout_revenue_per_user: Option<f64>,
    pub revenue_per_user_lift: Option<f64>,
    pub revenue_per_user_relative_lift_pct: Option<f64>,
    pub revenue_per_user_ci95: Option<(f64, f64)>,
    pub revenue_per_user_t: Option<f64>,
    pub revenue_per_user_df: Option<f64>,
    pub revenue_per_user_p_value: Option<f64>,
    pub revenue_per_user_significant: bool,
    pub incremental_net_revenue: Option<f64>,
    pub incremental_net_revenue_ci95: Option<(f64, f64)>,
    pub insufficient_sample: bool,
}

/// Pre-experiment covariate statistics per arm for CUPED variance reduction.
#[derive(Clone, Copy, Debug, Default)]
pub struct CupedCovariates {
    pub treatment_pre_mean: f64,
    pub holdout_pre_mean: f64,
    pub treatment_pre_variance: f64,
    pub holdout_pre_variance: f64,
    pub treatment_covariance: f64,
    pub holdout_covariance: f64,
}

/// Optional controls for CUPED, sequential always-valid testing (mSPRT), and SRM checks.
#[derive(Clone, Copy, Debug, Default)]
pub struct AdvancedLiftOptions {
    pub min_profiles_per_arm: f64,
    pub cuped: Option<CupedCovariates>,
    pub expected_holdout_share: Option<f64>,
    pub sequential_alpha: Option<f64>,
    pub conversion_mixing_variance: Option<f64>,
    pub revenue_mixing_variance: Option<f64>,
}

/// Pearson chi-squared goodness-of-fit check (1 df) for Sample-Ratio Mismatch.
#[derive(Clone, Copy, Debug, PartialEq)]
pub struct SrmCheck {
    pub expected_holdout_share: f64,
    pub observed_holdout_share: f64,
    pub chi_squared: f64,
    pub p_value: f64,
    pub detected: bool,
}

/// CUPED-adjusted net revenue per user lift using pre-experiment covariate regression.
#[derive(Clone, Copy, Debug, PartialEq)]
pub struct CupedLift {
    pub theta: f64,
    pub variance_reduction_pct: f64,
    pub adjusted_lift: f64,
    pub adjusted_relative_lift_pct: Option<f64>,
    pub adjusted_ci95: (f64, f64),
    pub adjusted_t: Option<f64>,
    pub adjusted_df: f64,
    pub adjusted_p_value: f64,
    pub adjusted_significant: bool,
    pub incremental_net_revenue: f64,
    pub incremental_net_revenue_ci95: (f64, f64),
}

/// Normal-mixture Sequential Probability Ratio Test (mSPRT) always-valid inference.
#[derive(Clone, Copy, Debug, PartialEq)]
pub struct SequentialInference {
    pub mixing_variance: f64,
    pub always_valid_p_value: f64,
    pub confidence_sequence: (f64, f64),
    pub significant: bool,
}

/// Combined base holdout lift plus SRM, CUPED, and sequential always-valid inference.
#[derive(Clone, Copy, Debug, PartialEq)]
pub struct AdvancedHoldoutLift {
    pub base: HoldoutLift,
    pub srm: Option<SrmCheck>,
    pub cuped: Option<CupedLift>,
    pub sequential_conversion: Option<SequentialInference>,
    pub sequential_revenue: Option<SequentialInference>,
}

const Z_95: f64 = 1.959963984540054;
const ALPHA: f64 = 0.05;
const SRM_ALPHA: f64 = 0.001;
const MIN_SRM_TOTAL: f64 = 20.;
const TINY: f64 = 1e-300;
const EPSILON: f64 = 1e-16;

/// Q(a, x), the regularized upper incomplete gamma function, by series or continued fraction.
fn gamma_q(a: f64, x: f64) -> f64 {
    if x <= 0. {
        return 1.;
    }
    let front = (-x + a * x.ln() - log_gamma(a)).exp();
    if x < a + 1. {
        let (mut term, mut sum, mut n) = (1. / a, 1. / a, a);
        for _ in 0..1000 {
            n += 1.;
            term *= x / n;
            sum += term;
            if term.abs() < sum.abs() * EPSILON {
                break;
            }
        }
        (1. - sum * front).max(0.)
    } else {
        let mut b = x + 1. - a;
        let (mut c, mut d) = (1. / TINY, 1. / b);
        let mut h = d;
        for i in 1..1000 {
            let an = -f64::from(i) * (f64::from(i) - a);
            b += 2.;
            d = an * d + b;
            if d.abs() < TINY {
                d = TINY;
            }
            c = b + an / c;
            if c.abs() < TINY {
                c = TINY;
            }
            d = 1. / d;
            let delta = d * c;
            h *= delta;
            if (delta - 1.).abs() < EPSILON {
                break;
            }
        }
        (front * h).min(1.)
    }
}

fn beta_fraction(a: f64, b: f64, x: f64) -> f64 {
    let (qab, qap, qam) = (a + b, a + 1., a - 1.);
    let mut c = 1.;
    let mut d = 1. - qab * x / qap;
    if d.abs() < TINY {
        d = TINY;
    }
    d = 1. / d;
    let mut h = d;
    for m in 1..10_000 {
        let m = f64::from(m);
        let m2 = 2. * m;
        for numerator in [
            m * (b - m) * x / ((qam + m2) * (a + m2)),
            -(a + m) * (qab + m) * x / ((a + m2) * (qap + m2)),
        ] {
            d = 1. + numerator * d;
            if d.abs() < TINY {
                d = TINY;
            }
            c = 1. + numerator / c;
            if c.abs() < TINY {
                c = TINY;
            }
            d = 1. / d;
            h *= d * c;
        }
        if (d * c - 1.).abs() < EPSILON {
            break;
        }
    }
    h
}

/// I_x(a, b), the regularized incomplete beta function.
fn regularized_beta(a: f64, b: f64, x: f64) -> f64 {
    if x <= 0. {
        return 0.;
    }
    if x >= 1. {
        return 1.;
    }
    let front =
        (log_gamma(a + b) - log_gamma(a) - log_gamma(b) + a * x.ln() + b * (-x).ln_1p()).exp();
    if x < (a + 1.) / (a + b + 2.) {
        (front * beta_fraction(a, b, x) / a).clamp(0., 1.)
    } else {
        (1. - front * beta_fraction(b, a, 1. - x) / b).clamp(0., 1.)
    }
}

/// Two-sided p-value of a standard normal statistic: Q(1/2, z^2 / 2) = erfc(|z| / sqrt 2).
fn normal_p_value(z: f64) -> f64 {
    gamma_q(0.5, z * z / 2.)
}

/// Two-sided p-value of a Student t statistic with `df` degrees of freedom.
fn student_p_value(t: f64, df: f64) -> f64 {
    regularized_beta(df / 2., 0.5, df / (df + t * t))
}

/// The t with a two-sided p-value of 5%, by a fixed-length bisection.
fn student_critical_95(df: f64) -> f64 {
    let mut high = 1.;
    while student_p_value(high, df) > ALPHA && high < 1e6 {
        high *= 2.;
    }
    let mut low = 0.;
    for _ in 0..100 {
        let mid = 0.5 * (low + high);
        if student_p_value(mid, df) > ALPHA {
            low = mid;
        } else {
            high = mid;
        }
    }
    0.5 * (low + high)
}

fn relative_pct(lift: f64, base: f64) -> Option<f64> {
    (base > 0.)
        .then(|| 100. * lift / base)
        .filter(|v| v.is_finite())
}

fn welch_se_and_df(vt: f64, nt: f64, vh: f64, nh: f64) -> (f64, f64) {
    let scale = vt.max(vh);
    if scale <= 0. || !scale.is_finite() {
        return (0., nt + nh - 2.);
    }
    let a = vt / scale;
    let b = vh / scale;
    let sum = a + b;
    let se = scale.sqrt() * sum.sqrt();
    let df = (sum * sum) / (a * a / (nt - 1.) + b * b / (nh - 1.));
    (se, df)
}

/// Two-proportion z test (pooled standard error for the test, unpooled for the Wald interval) on
/// conversion, and Welch's t test on net revenue per user. A significant result needs p < 0.05 and
/// at least `min_profiles_per_arm` profiles (never fewer than two) in each arm.
pub fn compute_holdout_lift(
    treatment: ArmStats,
    holdout: ArmStats,
    min_profiles_per_arm: f64,
) -> HoldoutLift {
    let (t, h) = (treatment.normalized(), holdout.normalized());
    let minimum = bounded_positive(min_profiles_per_arm, 1e12).max(2.);
    let insufficient_sample = t.profiles < minimum || h.profiles < minimum;
    let defined = t.profiles > 0. && h.profiles > 0.;

    let rate = |arm: ArmStats| (arm.profiles > 0.).then(|| arm.converters / arm.profiles);
    let rpu = |arm: ArmStats| (arm.profiles > 0.).then(|| arm.net_revenue / arm.profiles);
    let (rate_t, rate_h, rpu_t, rpu_h) = (rate(t), rate(h), rpu(t), rpu(h));

    let mut lift = HoldoutLift {
        treatment_conversion_rate: rate_t,
        holdout_conversion_rate: rate_h,
        conversion_lift: None,
        conversion_relative_lift_pct: None,
        conversion_ci95: None,
        conversion_z: None,
        conversion_p_value: None,
        conversion_significant: false,
        treatment_revenue_per_user: rpu_t,
        holdout_revenue_per_user: rpu_h,
        revenue_per_user_lift: None,
        revenue_per_user_relative_lift_pct: None,
        revenue_per_user_ci95: None,
        revenue_per_user_t: None,
        revenue_per_user_df: None,
        revenue_per_user_p_value: None,
        revenue_per_user_significant: false,
        incremental_net_revenue: None,
        incremental_net_revenue_ci95: None,
        insufficient_sample,
    };
    if !defined {
        return lift;
    }

    let (pt, ph) = (rate_t.unwrap(), rate_h.unwrap());
    let difference = pt - ph;
    let pooled = (t.converters + h.converters) / (t.profiles + h.profiles);
    let pooled_se = (pooled * (1. - pooled) * (1. / t.profiles + 1. / h.profiles)).sqrt();
    let (z, p) = if pooled_se > 0. {
        let z = difference / pooled_se;
        (z, normal_p_value(z))
    } else {
        (0., 1.)
    };
    let wald_se = (pt * (1. - pt) / t.profiles + ph * (1. - ph) / h.profiles).sqrt();
    lift.conversion_lift = Some(difference);
    lift.conversion_relative_lift_pct = relative_pct(difference, ph);
    lift.conversion_ci95 = Some((difference - Z_95 * wald_se, difference + Z_95 * wald_se));
    lift.conversion_z = Some(z);
    lift.conversion_p_value = Some(p);
    lift.conversion_significant = !insufficient_sample && p < ALPHA;

    let (mean_t, mean_h) = (rpu_t.unwrap(), rpu_h.unwrap());
    let difference = mean_t - mean_h;
    lift.revenue_per_user_lift = Some(difference);
    lift.revenue_per_user_relative_lift_pct = relative_pct(difference, mean_h);
    lift.incremental_net_revenue = Some(difference * t.profiles);
    if t.profiles < 2. || h.profiles < 2. {
        return lift;
    }
    let (vt, vh) = (
        t.net_revenue_variance / t.profiles,
        h.net_revenue_variance / h.profiles,
    );
    let (se, welch_df) = welch_se_and_df(vt, t.profiles, vh, h.profiles);
    let (statistic, df, p, half_width) = if se > 0. {
        let statistic = difference / se;
        (
            statistic,
            welch_df,
            student_p_value(statistic, welch_df),
            student_critical_95(welch_df) * se,
        )
    } else {
        // Both arms are constant: the difference is exact.
        (
            0.,
            t.profiles + h.profiles - 2.,
            if difference == 0. { 1. } else { 0. },
            0.,
        )
    };
    lift.revenue_per_user_ci95 = Some((difference - half_width, difference + half_width));
    lift.revenue_per_user_t = (se > 0.).then_some(statistic);
    lift.revenue_per_user_df = Some(df);
    lift.revenue_per_user_p_value = Some(p);
    lift.revenue_per_user_significant = !insufficient_sample && p < ALPHA;
    lift.incremental_net_revenue_ci95 = Some((
        (difference - half_width) * t.profiles,
        (difference + half_width) * t.profiles,
    ));
    lift
}

fn clamp_covariance(cov: f64, var_y: f64, var_x: f64) -> f64 {
    if !cov.is_finite() {
        return 0.;
    }
    let limit = var_y.sqrt() * var_x.sqrt();
    if limit.is_finite() {
        cov.clamp(-limit, limit)
    } else {
        0.
    }
}

/// Pearson chi-squared goodness-of-fit test (1 df) detecting Sample-Ratio Mismatch at p < 0.001.
pub fn compute_srm(
    treatment_profiles: f64,
    holdout_profiles: f64,
    expected_holdout_share: f64,
) -> Option<SrmCheck> {
    if !expected_holdout_share.is_finite()
        || expected_holdout_share <= 0.
        || expected_holdout_share >= 1.
    {
        return None;
    }
    let n_t = bounded_positive(treatment_profiles, 1e12).floor();
    let n_h = bounded_positive(holdout_profiles, 1e12).floor();
    let total = n_t + n_h;
    if total <= 0. {
        return None;
    }
    let expected_h = total * expected_holdout_share;
    let expected_t = total - expected_h;
    let chi_squared =
        (n_t - expected_t).powi(2) / expected_t + (n_h - expected_h).powi(2) / expected_h;
    let p_value = gamma_q(0.5, chi_squared / 2.);
    if !chi_squared.is_finite() || !p_value.is_finite() {
        return None;
    }
    Some(SrmCheck {
        expected_holdout_share,
        observed_holdout_share: n_h / total,
        chi_squared,
        p_value,
        detected: total >= MIN_SRM_TOTAL && p_value < SRM_ALPHA,
    })
}

/// Normal-mixture SPRT (Johari et al.) always-valid p-value and (1 - alpha) confidence sequence.
fn compute_msprt(
    diff: f64,
    variance_v: f64,
    mixing_variance: f64,
    alpha: f64,
    allow_significant: bool,
) -> Option<SequentialInference> {
    if !diff.is_finite()
        || !variance_v.is_finite()
        || variance_v <= 0.
        || !mixing_variance.is_finite()
        || mixing_variance <= 0.
    {
        return None;
    }
    let r = mixing_variance / variance_v;
    let inv_r = variance_v / mixing_variance;
    let w = 1. / (1. + inv_r);
    let ln_ratio = if r.is_finite() {
        r.ln_1p()
    } else {
        mixing_variance.ln() - variance_v.ln()
    };
    let z = diff / variance_v.sqrt();
    let log_lambda = -0.5 * ln_ratio + 0.5 * z.powi(2) * w;
    if log_lambda.is_nan() {
        return None;
    }
    let always_valid_p_value = if log_lambda <= 0. {
        1.
    } else {
        (-log_lambda).exp().clamp(0., 1.)
    };
    let half_width =
        variance_v.sqrt() * ((1. + inv_r) * (2. * (1. / alpha).ln() + ln_ratio)).sqrt();
    let low = diff - half_width;
    let high = diff + half_width;
    if !always_valid_p_value.is_finite()
        || !half_width.is_finite()
        || !low.is_finite()
        || !high.is_finite()
    {
        return None;
    }
    Some(SequentialInference {
        mixing_variance,
        always_valid_p_value,
        confidence_sequence: (low, high),
        significant: allow_significant && always_valid_p_value < alpha,
    })
}

/// Computes base holdout lift alongside Sample-Ratio Mismatch, CUPED variance reduction,
/// and normal-mixture sequential always-valid p-values (mSPRT).
pub fn compute_advanced_holdout_lift(
    treatment: ArmStats,
    holdout: ArmStats,
    options: AdvancedLiftOptions,
) -> AdvancedHoldoutLift {
    let mut base = compute_holdout_lift(treatment, holdout, options.min_profiles_per_arm);
    let (t, h) = (treatment.normalized(), holdout.normalized());
    let minimum = bounded_positive(options.min_profiles_per_arm, 1e12).max(2.);
    let alpha = match options.sequential_alpha {
        Some(a) if (0.001..=0.25).contains(&a) => a,
        _ => ALPHA,
    };

    let srm = options
        .expected_holdout_share
        .and_then(|share| compute_srm(t.profiles, h.profiles, share));
    let srm_detected = srm.is_some_and(|s| s.detected);
    if srm_detected {
        base.conversion_significant = false;
        base.revenue_per_user_significant = false;
    }
    let allow_significant = !base.insufficient_sample && !srm_detected;

    // Sequential mSPRT on conversion rate (unpooled sampling variance of rate difference).
    let sequential_conversion = if t.profiles > 0. && h.profiles > 0. {
        let pt = t.converters / t.profiles;
        let ph = h.converters / h.profiles;
        let diff = pt - ph;
        let v = pt * (1. - pt) / t.profiles + ph * (1. - ph) / h.profiles;
        let pooled = (t.converters + h.converters) / (t.profiles + h.profiles);
        let default_tau_sq = (2. * pooled * (1. - pooled) / minimum).max(1e-6);
        let tau_sq = match options.conversion_mixing_variance {
            Some(x) if x.is_finite() && x > 0. => x,
            _ => default_tau_sq,
        };
        compute_msprt(diff, v, tau_sq, alpha, allow_significant)
    } else {
        None
    };

    // CUPED variance reduction on net revenue per user.
    let mut rev_var_t_used = t.net_revenue_variance;
    let mut rev_var_h_used = h.net_revenue_variance;
    let mut rev_diff_used = base.revenue_per_user_lift;

    let cuped = if let (Some(cov), Some(raw_diff)) = (options.cuped, base.revenue_per_user_lift) {
        if t.profiles >= 2. && h.profiles >= 2. && raw_diff.is_finite() {
            let pre_mean_t = if cov.treatment_pre_mean.is_finite() {
                cov.treatment_pre_mean
            } else {
                0.
            };
            let pre_mean_h = if cov.holdout_pre_mean.is_finite() {
                cov.holdout_pre_mean
            } else {
                0.
            };
            let var_x_t = bounded_positive(cov.treatment_pre_variance, f64::MAX);
            let var_x_h = bounded_positive(cov.holdout_pre_variance, f64::MAX);
            let cov_t = clamp_covariance(cov.treatment_covariance, t.net_revenue_variance, var_x_t);
            let cov_h = clamp_covariance(cov.holdout_covariance, h.net_revenue_variance, var_x_h);
            let denom = (t.profiles - 1.) + (h.profiles - 1.);
            let wt = (t.profiles - 1.) / denom;
            let wh = (h.profiles - 1.) / denom;
            let pooled_var_x = wt * var_x_t + wh * var_x_h;
            let pooled_cov_xy = wt * cov_t + wh * cov_h;
            let theta = if pooled_var_x > 0. {
                pooled_cov_xy / pooled_var_x
            } else {
                0.
            };
            let quad_t = if var_x_t > 0. {
                theta * (theta * var_x_t)
            } else {
                0.
            };
            let quad_h = if var_x_h > 0. {
                theta * (theta * var_x_h)
            } else {
                0.
            };
            let raw_adj_t = t.net_revenue_variance - 2. * theta * cov_t + quad_t;
            let raw_adj_h = h.net_revenue_variance - 2. * theta * cov_h + quad_h;
            let adjusted_lift = raw_diff - theta * (pre_mean_t - pre_mean_h);
            if !theta.is_finite()
                || !raw_adj_t.is_finite()
                || !raw_adj_h.is_finite()
                || !adjusted_lift.is_finite()
            {
                None
            } else {
                let var_adj_t = if raw_adj_t <= 1e-12 * t.net_revenue_variance {
                    0.
                } else {
                    raw_adj_t
                };
                let var_adj_h = if raw_adj_h <= 1e-12 * h.net_revenue_variance {
                    0.
                } else {
                    raw_adj_h
                };
                let vt_raw = t.net_revenue_variance / t.profiles;
                let vh_raw = h.net_revenue_variance / h.profiles;
                let vt_adj = var_adj_t / t.profiles;
                let vh_adj = var_adj_h / h.profiles;
                let (se_adj, welch_df) = welch_se_and_df(vt_adj, t.profiles, vh_adj, h.profiles);
                if !se_adj.is_finite() || !welch_df.is_finite() {
                    None
                } else {
                    let scale_raw = vt_raw.max(vh_raw);
                    let variance_reduction_pct = if scale_raw > 0. {
                        let ratio = (vt_adj / scale_raw + vh_adj / scale_raw)
                            / (vt_raw / scale_raw + vh_raw / scale_raw);
                        if ratio.is_finite() {
                            (100. * (1. - ratio)).clamp(0., 100.)
                        } else {
                            0.
                        }
                    } else {
                        0.
                    };
                    let (adjusted_t, adjusted_df, adjusted_p_value, half_width) = if se_adj > 0. {
                        let stat = adjusted_lift / se_adj;
                        (
                            Some(stat),
                            welch_df,
                            student_p_value(stat, welch_df),
                            student_critical_95(welch_df) * se_adj,
                        )
                    } else {
                        (
                            None,
                            t.profiles + h.profiles - 2.,
                            if adjusted_lift == 0. { 1. } else { 0. },
                            0.,
                        )
                    };
                    let ci_low = adjusted_lift - half_width;
                    let ci_high = adjusted_lift + half_width;
                    let inc_rev = adjusted_lift * t.profiles;
                    let inc_ci_low = ci_low * t.profiles;
                    let inc_ci_high = ci_high * t.profiles;
                    if !adjusted_df.is_finite()
                        || !adjusted_p_value.is_finite()
                        || !half_width.is_finite()
                        || !ci_low.is_finite()
                        || !ci_high.is_finite()
                        || !inc_rev.is_finite()
                        || !inc_ci_low.is_finite()
                        || !inc_ci_high.is_finite()
                        || adjusted_t.is_some_and(|s| !s.is_finite())
                    {
                        None
                    } else {
                        rev_var_t_used = var_adj_t;
                        rev_var_h_used = var_adj_h;
                        rev_diff_used = Some(adjusted_lift);
                        Some(CupedLift {
                            theta,
                            variance_reduction_pct,
                            adjusted_lift,
                            adjusted_relative_lift_pct: relative_pct(
                                adjusted_lift,
                                h.net_revenue / h.profiles,
                            ),
                            adjusted_ci95: (ci_low, ci_high),
                            adjusted_t,
                            adjusted_df,
                            adjusted_p_value,
                            adjusted_significant: allow_significant && adjusted_p_value < ALPHA,
                            incremental_net_revenue: inc_rev,
                            incremental_net_revenue_ci95: (inc_ci_low, inc_ci_high),
                        })
                    }
                }
            }
        } else {
            None
        }
    } else {
        None
    };

    // Sequential mSPRT on RPU (uses CUPED-adjusted lift & variance when CUPED is active).
    let sequential_revenue = if let Some(diff) = rev_diff_used {
        if t.profiles >= 2. && h.profiles >= 2. {
            let v = rev_var_t_used / t.profiles + rev_var_h_used / h.profiles;
            let denom = (t.profiles - 1.) + (h.profiles - 1.);
            let pooled_unit_var = ((t.profiles - 1.) / denom) * rev_var_t_used
                + ((h.profiles - 1.) / denom) * rev_var_h_used;
            let default_tau_sq = (2. * pooled_unit_var / minimum).max(1e-6);
            let tau_sq = match options.revenue_mixing_variance {
                Some(x) if x.is_finite() && x > 0. => x,
                _ => default_tau_sq,
            };
            compute_msprt(diff, v, tau_sq, alpha, allow_significant)
        } else {
            None
        }
    } else {
        None
    };

    AdvancedHoldoutLift {
        base,
        srm,
        cuped,
        sequential_conversion,
        sequential_revenue,
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn special_functions_match_reference_values() {
        assert!((normal_p_value(Z_95) - 0.05).abs() < 1e-12);
        assert!((normal_p_value(0.) - 1.).abs() < 1e-15);
        assert!((normal_p_value(3.) - 0.002_699_796_063_260_207).abs() < 1e-13);
        assert!((student_p_value(2.228_138_851_986_274, 10.) - 0.05).abs() < 1e-11);
        assert!((student_critical_95(1.) - 12.706_204_736_174_7).abs() < 1e-9);
        assert!((student_critical_95(30.) - 2.042_272_456_301_238).abs() < 1e-10);
        assert!((student_critical_95(1e5) - Z_95).abs() < 1e-4);
    }
}
