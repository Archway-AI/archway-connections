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

const Z_95: f64 = 1.959963984540054;
const ALPHA: f64 = 0.05;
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
    let front = (log_gamma(a + b) - log_gamma(a) - log_gamma(b) + a * x.ln() + b * (-x).ln_1p()).exp();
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
    (base > 0.).then(|| 100. * lift / base)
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
    let se = (vt + vh).sqrt();
    let (statistic, df, p, half_width) = if se > 0. {
        let df = (vt + vh) * (vt + vh)
            / (vt * vt / (t.profiles - 1.) + vh * vh / (h.profiles - 1.));
        let statistic = difference / se;
        (
            statistic,
            df,
            student_p_value(statistic, df),
            student_critical_95(df) * se,
        )
    } else {
        // Both arms are constant: the difference is exact.
        (0., t.profiles + h.profiles - 2., if difference == 0. { 1. } else { 0. }, 0.)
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
