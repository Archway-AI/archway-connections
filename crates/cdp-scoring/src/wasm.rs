// SPDX-License-Identifier: Apache-2.0

use super::*;
use std::sync::Mutex;

/// Rows in one input frame. Larger cohorts stream through `cohort_push` in frames of this size.
const MAX_ROWS: usize = 20_000;
const MAX_COHORT_ROWS: usize = 250_000;
const IN_HEADER: usize = 8;
const IN_WIDTH: usize = 35;
const OUT_HEADER: usize = 7;
const OUT_WIDTH: usize = 36;
const LIFT_IN: usize = 9;
const LIFT_OUT: usize = 23;
const LIFT_V2_IN: usize = 20;
const LIFT_V2_OUT: usize = 28;

enum Session {
    Idle,
    Building(CohortBuilder),
    Ready(Cohort, clv::ForecastCache),
}

struct State {
    input: Vec<f64>,
    output: Vec<f64>,
    session: Session,
    lift_input: [f64; LIFT_IN],
    lift_output: [f64; LIFT_OUT],
    lift_v2_input: [f64; LIFT_V2_IN],
    lift_v2_output: [f64; LIFT_V2_OUT],
}

static STATE: Mutex<State> = Mutex::new(State {
    input: Vec::new(),
    output: Vec::new(),
    session: Session::Idle,
    lift_input: [0.; LIFT_IN],
    lift_output: [0.; LIFT_OUT],
    lift_v2_input: [0.; LIFT_V2_IN],
    lift_v2_output: [0.; LIFT_V2_OUT],
});

fn frame(state: &State, rows: usize) -> Option<Vec<ProfileFeatures>> {
    if rows > MAX_ROWS || state.input.len() != IN_HEADER + rows * IN_WIDTH {
        return None;
    }
    Some(
        state.input[IN_HEADER..]
            .chunks_exact(IN_WIDTH)
            .map(|values| ProfileFeatures {
                rfm: RfmFeatures {
                    recency_days: values[0],
                    frequency_count: values[1],
                    monetary_net: values[2],
                },
                clv: ClvFeatures {
                    frequency: values[3],
                    recency: values[4],
                    age: values[5],
                    monetary_avg: values[6],
                },
                engagement: EngagementFeatures {
                    verified_opens: values[7],
                    human_clicks: values[8],
                    sessions: values[9],
                    purchases: values[10],
                },
                local_hours: values[11..].try_into().unwrap(),
            })
            .collect(),
    )
}

/// Header slot 0 selects calibration (0) or the model in slots 1 to 7 (1).
fn header_model(state: &State) -> Option<Option<Model>> {
    match state.input.first() {
        Some(0.) => Some(None),
        Some(1.) => Some(Some(Model::from_array(
            state.input[1..IN_HEADER].try_into().unwrap(),
        ))),
        _ => None,
    }
}

fn write_scores(
    output: &mut Vec<f64>,
    cohort: &Cohort,
    rows: &[ProfileFeatures],
    cache: Option<&mut clv::ForecastCache>,
) -> *const f64 {
    output.clear();
    output.reserve(OUT_HEADER + rows.len() * OUT_WIDTH);
    output.extend_from_slice(&cohort.model.as_array());
    for s in cohort.iter_scores(rows, cache) {
        output.extend_from_slice(&[
            f64::from(s.rfm.recency),
            f64::from(s.rfm.frequency),
            f64::from(s.rfm.monetary),
            f64::from(s.rfm.segment as u8),
            s.clv.p_alive,
            s.clv.predicted_orders_90d,
            s.clv.predicted_clv_365d,
            s.clv.expected_next_order_days.unwrap_or(-1.),
            s.engagement.score_0_100,
            f64::from(s.engagement.status as u8),
            s.send_time.best_local_hour as f64,
            s.send_time.confidence_0_1,
        ]);
        output.extend_from_slice(&s.send_time.distribution);
    }
    output.as_ptr()
}

#[unsafe(no_mangle)]
pub extern "C" fn scoring_input(rows: usize) -> *mut f64 {
    let mut state = STATE.lock().unwrap();
    state.input.clear();
    state.output.clear();
    if rows > MAX_ROWS {
        return std::ptr::null_mut();
    }
    state.input.resize(IN_HEADER + rows * IN_WIDTH, 0.);
    state.input.as_mut_ptr()
}

/// Scores one frame as a whole cohort.
#[unsafe(no_mangle)]
pub extern "C" fn score_profiles(rows: usize) -> *const f64 {
    let state = &mut *STATE.lock().unwrap();
    let (Some(features), Some(model)) = (frame(state, rows), header_model(state)) else {
        return std::ptr::null();
    };
    let cohort = Cohort::from_batch(&features, model);
    write_scores(&mut state.output, &cohort, &features, None)
}

/// Starts pass one of a chunked cohort, discarding any earlier cohort.
#[unsafe(no_mangle)]
pub extern "C" fn cohort_begin() -> u32 {
    STATE.lock().unwrap().session = Session::Building(CohortBuilder::default());
    1
}

/// Adds the current frame to the cohort. A rejected frame ends the cohort.
#[unsafe(no_mangle)]
pub extern "C" fn cohort_push(rows: usize) -> u32 {
    let state = &mut *STATE.lock().unwrap();
    let features = frame(state, rows);
    match (&mut state.session, features) {
        (Session::Building(builder), Some(features))
            if builder.rows() + features.len() <= MAX_COHORT_ROWS =>
        {
            builder.push(&features);
            1
        }
        _ => {
            state.session = Session::Idle;
            0
        }
    }
}

/// Ends pass one. Returns the model, then the cohort, fitting and calibration row counts.
#[unsafe(no_mangle)]
pub extern "C" fn calibrate_from_sample() -> *const f64 {
    let state = &mut *STATE.lock().unwrap();
    let model = header_model(state);
    let session = std::mem::replace(&mut state.session, Session::Idle);
    let (Session::Building(builder), Some(model)) = (session, model) else {
        return std::ptr::null();
    };
    let cohort = builder.finish(model);
    state.output.clear();
    state.output.extend_from_slice(&cohort.model.as_array());
    state.output.extend_from_slice(&[
        cohort.rows as f64,
        cohort.fitting_rows as f64,
        cohort.calibration_rows as f64,
    ]);
    state.session = Session::Ready(cohort, clv::ForecastCache::default());
    state.output.as_ptr()
}

/// Pass two: scores the current frame against the calibrated cohort.
#[unsafe(no_mangle)]
pub extern "C" fn score_profiles_with_model(rows: usize) -> *const f64 {
    let state = &mut *STATE.lock().unwrap();
    let features = frame(state, rows);
    let (Session::Ready(cohort, cache), Some(features)) = (&mut state.session, features) else {
        return std::ptr::null();
    };
    write_scores(
        &mut state.output,
        cohort,
        &features,
        (rows < cohort.rows).then_some(cache),
    )
}

/// Treatment then holdout as (profiles, converters, net revenue, net revenue variance), then the
/// minimum profiles per arm.
#[unsafe(no_mangle)]
pub extern "C" fn holdout_lift_input() -> *mut f64 {
    STATE.lock().unwrap().lift_input.as_mut_ptr()
}

#[unsafe(no_mangle)]
pub extern "C" fn compute_holdout_lift() -> *const f64 {
    let state = &mut *STATE.lock().unwrap();
    let v = state.lift_input;
    let arm = |i: usize| ArmStats {
        profiles: v[i],
        converters: v[i + 1],
        net_revenue: v[i + 2],
        net_revenue_variance: v[i + 3],
    };
    let l = super::compute_holdout_lift(arm(0), arm(4), v[8]);
    let n = |value: Option<f64>| value.unwrap_or(f64::NAN);
    let low = |ci: Option<(f64, f64)>| ci.map_or(f64::NAN, |c| c.0);
    let high = |ci: Option<(f64, f64)>| ci.map_or(f64::NAN, |c| c.1);
    let flag = |value: bool| if value { 1. } else { 0. };
    state.lift_output = [
        n(l.treatment_conversion_rate),
        n(l.holdout_conversion_rate),
        n(l.conversion_lift),
        n(l.conversion_relative_lift_pct),
        low(l.conversion_ci95),
        high(l.conversion_ci95),
        n(l.conversion_z),
        n(l.conversion_p_value),
        flag(l.conversion_significant),
        n(l.treatment_revenue_per_user),
        n(l.holdout_revenue_per_user),
        n(l.revenue_per_user_lift),
        n(l.revenue_per_user_relative_lift_pct),
        low(l.revenue_per_user_ci95),
        high(l.revenue_per_user_ci95),
        n(l.revenue_per_user_t),
        n(l.revenue_per_user_df),
        n(l.revenue_per_user_p_value),
        flag(l.revenue_per_user_significant),
        n(l.incremental_net_revenue),
        low(l.incremental_net_revenue_ci95),
        high(l.incremental_net_revenue_ci95),
        flag(l.insufficient_sample),
    ];
    state.lift_output.as_ptr()
}

/// Advanced lift input layout (20 f64s):
/// 0..4 treatment arm, 4..8 holdout arm, 8 min_profiles_per_arm, 9 has_cuped (1/0),
/// 10..16 cuped (t_pre_mean, h_pre_mean, t_pre_var, h_pre_var, t_cov, h_cov),
/// 16 expected_holdout_share (NaN if omitted), 17 sequential_alpha (NaN for default 0.05),
/// 18 conversion_mixing_variance (NaN for auto), 19 revenue_mixing_variance (NaN for auto).
#[unsafe(no_mangle)]
pub extern "C" fn holdout_lift_v2_input() -> *mut f64 {
    STATE.lock().unwrap().lift_v2_input.as_mut_ptr()
}

#[unsafe(no_mangle)]
pub extern "C" fn compute_holdout_lift_v2() -> *const f64 {
    let state = &mut *STATE.lock().unwrap();
    let v = state.lift_v2_input;
    let arm = |i: usize| ArmStats {
        profiles: v[i],
        converters: v[i + 1],
        net_revenue: v[i + 2],
        net_revenue_variance: v[i + 3],
    };
    let opt = |x: f64| if x.is_nan() { None } else { Some(x) };
    let cuped = if v[9] == 1. {
        Some(CupedCovariates {
            treatment_pre_mean: v[10],
            holdout_pre_mean: v[11],
            treatment_pre_variance: v[12],
            holdout_pre_variance: v[13],
            treatment_covariance: v[14],
            holdout_covariance: v[15],
        })
    } else {
        None
    };
    let adv = super::compute_advanced_holdout_lift(
        arm(0),
        arm(4),
        AdvancedLiftOptions {
            min_profiles_per_arm: v[8],
            cuped,
            expected_holdout_share: opt(v[16]),
            sequential_alpha: opt(v[17]),
            conversion_mixing_variance: opt(v[18]),
            revenue_mixing_variance: opt(v[19]),
        },
    );
    let flag = |b: bool| if b { 1. } else { 0. };
    let srm = adv.srm;
    let c = adv.cuped;
    let sc = adv.sequential_conversion;
    let sr = adv.sequential_revenue;
    state.lift_v2_output = [
        // 0..5 SRM
        srm.map_or(f64::NAN, |s| s.expected_holdout_share),
        srm.map_or(f64::NAN, |s| s.observed_holdout_share),
        srm.map_or(f64::NAN, |s| s.chi_squared),
        srm.map_or(f64::NAN, |s| s.p_value),
        srm.map_or(f64::NAN, |s| flag(s.detected)),
        // 5..18 CUPED
        c.map_or(f64::NAN, |x| x.theta),
        c.map_or(f64::NAN, |x| x.variance_reduction_pct),
        c.map_or(f64::NAN, |x| x.adjusted_lift),
        c.and_then(|x| x.adjusted_relative_lift_pct)
            .unwrap_or(f64::NAN),
        c.map_or(f64::NAN, |x| x.adjusted_ci95.0),
        c.map_or(f64::NAN, |x| x.adjusted_ci95.1),
        c.and_then(|x| x.adjusted_t).unwrap_or(f64::NAN),
        c.map_or(f64::NAN, |x| x.adjusted_df),
        c.map_or(f64::NAN, |x| x.adjusted_p_value),
        c.map_or(f64::NAN, |x| flag(x.adjusted_significant)),
        c.map_or(f64::NAN, |x| x.incremental_net_revenue),
        c.map_or(f64::NAN, |x| x.incremental_net_revenue_ci95.0),
        c.map_or(f64::NAN, |x| x.incremental_net_revenue_ci95.1),
        // 18..23 Sequential conversion
        sc.map_or(f64::NAN, |x| x.mixing_variance),
        sc.map_or(f64::NAN, |x| x.always_valid_p_value),
        sc.map_or(f64::NAN, |x| x.confidence_sequence.0),
        sc.map_or(f64::NAN, |x| x.confidence_sequence.1),
        sc.map_or(f64::NAN, |x| flag(x.significant)),
        // 23..28 Sequential revenue
        sr.map_or(f64::NAN, |x| x.mixing_variance),
        sr.map_or(f64::NAN, |x| x.always_valid_p_value),
        sr.map_or(f64::NAN, |x| x.confidence_sequence.0),
        sr.map_or(f64::NAN, |x| x.confidence_sequence.1),
        sr.map_or(f64::NAN, |x| flag(x.significant)),
    ];
    state.lift_v2_output.as_ptr()
}

#[test]
fn recalibration_discards_both_grids_and_forecast_pairs() {
    for (a, second_age) in [(0.5, 60.), (3., 55.)] {
        let model = Model {
            a,
            ..Model::default()
        };
        assert_eq!(cohort_begin(), 1);
        assert!(!scoring_input(2).is_null());
        {
            let mut state = STATE.lock().unwrap();
            state.input[0] = 1.;
            state.input[1..IN_HEADER].copy_from_slice(&model.as_array());
            state.input[IN_HEADER + 5] = 45.;
            state.input[IN_HEADER + IN_WIDTH + 5] = second_age;
        }
        assert_eq!(cohort_push(2), 1);
        assert!(!calibrate_from_sample().is_null());

        // A new age at the same frequency exercises the grid independently of a pair hit.
        for age in [45., second_age] {
            assert!(!scoring_input(1).is_null());
            STATE.lock().unwrap().input[IN_HEADER + 5] = age;
            assert!(!score_profiles_with_model(1).is_null());
            let orders = STATE.lock().unwrap().output[OUT_HEADER + 5];
            let row = ClvFeatures {
                frequency: 0.,
                recency: 0.,
                age,
                monetary_avg: 0.,
            };
            assert_eq!(
                orders,
                score_clv_bgnbd_batch(&[row], model)[0].predicted_orders_90d
            );
        }
    }
}
