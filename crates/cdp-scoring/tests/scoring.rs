use archway_cdp_scoring::*;

fn close(actual: f64, expected: f64, tolerance: f64) {
    assert!(
        (actual - expected).abs() <= tolerance,
        "{actual} != {expected}"
    );
}

#[test]
fn rank_queries_match_exact_midranks_after_each_page() {
    let mut ranks = RankSketch::default();
    let mut keys = Vec::new();
    for i in 0..40 {
        let mut page = [(i % 7) as f64, 0., 3., -0., -2., (i % 11) as f64];
        keys.extend_from_slice(&page);
        ranks.push(&mut page);
        for j in -5..24 {
            let probe = j as f64 / 2.;
            let below = keys.iter().filter(|&&x| x < probe).count();
            let equal = keys.iter().filter(|&&x| x == probe).count();
            let expected = (5 * (2 * below + equal) / (2 * keys.len())).min(4);
            assert_eq!(ranks.quintile(probe), 1 + expected as u8);
        }
    }
}

#[test]
fn rfm_uses_quintiles_and_keeps_ties_together() {
    let rows: Vec<_> = (1..=5)
        .map(|n| RfmFeatures {
            recency_days: f64::from(6 - n),
            frequency_count: f64::from(n + 1),
            monetary_net: f64::from(n * 10),
        })
        .collect();
    let scores = score_rfm_batch(&rows);
    assert_eq!(
        scores.iter().map(|r| r.recency).collect::<Vec<_>>(),
        vec![1, 2, 3, 4, 5]
    );
    assert_eq!(scores[4].segment, RfmSegment::Champions);
    assert_eq!(scores[0].segment, RfmSegment::Hibernating);
    let ties = score_rfm_batch(&[rows[4]; 9]);
    assert!(
        ties.iter()
            .all(|row| row.recency == 3 && row.frequency == 3 && row.monetary == 3)
    );
    assert!(score_rfm_batch(&[]).is_empty());
    let empty = RfmFeatures {
        recency_days: f64::NAN,
        frequency_count: f64::NAN,
        monetary_net: f64::INFINITY,
    };
    assert_eq!(score_rfm_batch(&[empty])[0].segment, RfmSegment::New);
}

#[test]
fn bg_nbd_and_gamma_gamma_match_independent_closed_form() {
    let model = Model {
        r: 2.,
        alpha: 15.,
        a: 1.,
        b: 1.,
        p: 4.,
        q: 3.,
        gamma: 10.,
    };
    let row = ClvFeatures {
        frequency: 0.,
        recency: 0.,
        age: 40.,
        monetary_avg: 0.,
    };
    let scores = score_clv_bgnbd_batch(
        &[
            row,
            ClvFeatures {
                frequency: 2.,
                recency: 30.,
                monetary_avg: 30.,
                ..row
            },
        ],
        model,
    );
    let expected = |days: f64| {
        let c = days / 55.;
        c.ln_1p() + c / (1. + c)
    };
    close(scores[0].p_alive, 1., 0.);
    close(scores[0].predicted_orders_90d, expected(90.), 1e-10);
    close(scores[0].predicted_clv_365d, expected(365.) * 20., 1e-9);
    // Gamma-Gamma E[spend] = p (gamma + x * mean) / (p x + q - 1): the prior mean 4 * 10 / 2 with no repeat orders.
    close(scores[0].predicted_aov, 20., 1e-12);
    close(
        scores[1].predicted_aov,
        4. * (10. + 2. * 30.) / (4. * 2. + 3. - 1.),
        1e-12,
    );
    close(scores[0].expected_next_order_days.unwrap(), 55., 1e-10);
    close(
        scores[1].p_alive,
        1. / (1. + 0.5 * (55_f64 / 45.).powi(4)),
        1e-12,
    );
    close(
        scores[1].predicted_orders_90d,
        1.667_907_358_334_448_1,
        1e-9,
    );
    close(scores[1].predicted_clv_365d, 92.212_141_563_951_5, 1e-8);
}

#[test]
fn matching_purchase_histories_keep_their_weight_and_individual_spend() {
    let rows = [
        (1., 14., 50., 40.),
        (2., 12., 54., 10.),
        (0., 0., 49., 9000.),
        (3., 36., 38., 40.),
        (0., 0., 49., 4000.),
        (1., 22., 50., 79.),
        (1., 14., 50., 30.),
        (2., 12., 54., 50.),
        (1., 14., 50., 10.),
        (2., 12., 54., 30.),
        (2., 12., 54., 55.),
    ]
    .map(|(frequency, recency, age, monetary_avg)| ClvFeatures {
        frequency,
        recency,
        age,
        monetary_avg,
    });
    // Reference fit from the original per-profile likelihoods.
    let expected = [
        2.542394742031071,
        38.49053972883402,
        7.61762855577012,
        7.1966258819012925,
        4.532593812267305,
        3.294855420923479,
        21.655725991943797,
    ];
    for (actual, target) in calibrate_from_sample(&rows)
        .as_array()
        .into_iter()
        .zip(expected)
    {
        close(actual, target, 1e-10);
    }
}

#[test]
fn first_purchases_only_supply_the_prior_when_nobody_repeats() {
    let rows = [10., 20., 30., 40., 50., 60.].map(|monetary_avg| ClvFeatures {
        frequency: 0.,
        recency: 0.,
        age: 30.,
        monetary_avg,
    });
    assert_eq!(
        calibrate(&rows),
        Model {
            gamma: 17.5,
            ..Model::default()
        }
    );
}

#[test]
fn calibration_and_extreme_inputs_are_finite_and_deterministic() {
    let baseline = Model::default();
    assert_eq!(calibrate(&[]), baseline);
    let rows: Vec<_> = (1..=20)
        .map(|n| ClvFeatures {
            frequency: f64::from(n % 6),
            recency: f64::from(n * 3),
            age: 70.,
            monetary_avg: f64::from(n * n),
        })
        .collect();
    let fitted = calibrate(&rows);
    assert_ne!(fitted, baseline);
    assert_eq!(calibrate(&rows), fitted);
    let rows = [ClvFeatures {
        frequency: f64::MAX,
        recency: f64::NEG_INFINITY,
        age: f64::NAN,
        monetary_avg: -5.,
    }];
    for score in score_clv_bgnbd_batch(
        &rows,
        Model {
            r: f64::NAN,
            alpha: -1.,
            a: f64::MAX,
            ..fitted
        },
    ) {
        assert!((0. ..=1.).contains(&score.p_alive));
        assert!(score.predicted_orders_90d.is_finite());
        assert!(score.predicted_clv_365d.is_finite());
        assert!(score.predicted_aov.is_finite() && score.predicted_aov >= 0.);
    }
    let first = ClvFeatures {
        frequency: 0.,
        recency: 0.,
        age: 10.,
        monetary_avg: 0.,
    };
    assert_eq!(
        score_clv_bgnbd_batch(&[first], Model { r: 1., ..baseline })[0].expected_next_order_days,
        None
    );
}

#[test]
fn engagement_and_send_time_handle_sparse_inputs() {
    let rows = [
        EngagementFeatures::default(),
        EngagementFeatures {
            verified_opens: 1.,
            human_clicks: 1.,
            sessions: 1.,
            purchases: 1.,
        },
    ];
    let engagement = score_engagement_sunset_batch(&rows);
    assert_eq!(engagement[0].status, EngagementStatus::SunsetCandidate);
    assert_eq!(engagement[1].status, EngagementStatus::Active);
    close(
        engagement[1].score_0_100,
        100. * (1. - (-1.6_f64).exp()),
        1e-12,
    );
    let mut prior = [0.; 24];
    prior[10] = 100.;
    let mut two_opens = [0.; 24];
    two_opens[17] = 2.;
    let mut frequent = two_opens;
    frequent[17] = 40.;
    let affinity = score_send_time_affinity_batch(&[two_opens, frequent, [0.; 24]], prior);
    assert_eq!(affinity[0].best_local_hour, 10);
    assert_eq!(affinity[1].best_local_hour, 17);
    close(affinity[0].distribution.iter().sum(), 1., 1e-12);
    assert_eq!(affinity[2].confidence_0_1, 0.);
}

#[test]
fn fractional_dropout_priors_match_high_precision_integrals() {
    // These constants come from 80-digit direct Beta-density integration.
    let score = score_clv_bgnbd_batch(
        &[ClvFeatures {
            frequency: 3.,
            recency: 31.7,
            age: 68.1,
            monetary_avg: 14.2,
        }],
        Model {
            r: 0.35,
            alpha: 6.4,
            a: 0.35,
            b: 4.2,
            p: 4.2,
            q: 2.8,
            gamma: 7.3,
        },
    )[0];
    close(score.p_alive, 0.652_015_907_395_692_4, 1e-12);
    close(score.predicted_orders_90d, 2.393_080_127_435_177_5, 1e-10);
    close(score.predicted_clv_365d, 118.820_410_152_025_9, 1e-9);
    close(
        score.predicted_aov,
        4.2 * (7.3 + 3. * 14.2) / (4.2 * 3. + 2.8 - 1.),
        1e-12,
    );
    let score = score_clv_bgnbd_batch(
        &[ClvFeatures {
            frequency: 0.,
            recency: 0.,
            age: 0.,
            monetary_avg: 0.,
        }],
        Model {
            r: 0.25,
            alpha: 0.25,
            a: 0.25,
            b: 0.25,
            p: 4.,
            q: 3.,
            gamma: 10.,
        },
    )[0];
    close(score.predicted_orders_90d, 15.227_013_247_870_448, 1e-9);
    close(score.predicted_clv_365d, 857.940_900_830_434_7, 1e-9);
    assert_eq!(score.expected_next_order_days, None);
}

fn profile(i: u64) -> ProfileFeatures {
    // A fixed LCG gives repeatable, unsorted cohorts with many ties.
    let mut seed = i
        .wrapping_mul(6_364_136_223_846_793_005)
        .wrapping_add(1_442_695_040_888_963_407);
    let mut next = |modulus: u64| {
        seed = seed.wrapping_mul(6_364_136_223_846_793_005).wrapping_add(1);
        ((seed >> 33) % modulus) as f64
    };
    let orders = next(7);
    let mut local_hours = [0.; 24];
    local_hours[next(24) as usize] = next(9);
    ProfileFeatures {
        rfm: RfmFeatures {
            recency_days: if orders > 0. {
                next(400)
            } else {
                f64::INFINITY
            },
            frequency_count: orders,
            monetary_net: orders * next(9000),
        },
        clv: ClvFeatures {
            frequency: (orders - 1.).max(0.),
            recency: next(200),
            age: 200. + next(300),
            monetary_avg: next(9000),
        },
        engagement: EngagementFeatures {
            verified_opens: next(5) / 3.,
            human_clicks: next(3) / 4.,
            sessions: next(4) / 5.,
            purchases: orders / 6.,
        },
        local_hours,
    }
}

fn same_scores(left: &[ProfileScore], right: &[ProfileScore]) {
    assert_eq!(left.len(), right.len());
    for (l, r) in left.iter().zip(right) {
        assert_eq!(l.rfm, r.rfm);
        assert_eq!(l.clv.p_alive.to_bits(), r.clv.p_alive.to_bits());
        assert_eq!(
            l.clv.predicted_clv_365d.to_bits(),
            r.clv.predicted_clv_365d.to_bits()
        );
        assert_eq!(
            l.clv.expected_next_order_days,
            r.clv.expected_next_order_days
        );
        assert_eq!(l.engagement.status, r.engagement.status);
        assert_eq!(
            l.engagement.score_0_100.to_bits(),
            r.engagement.score_0_100.to_bits()
        );
        assert_eq!(
            l.send_time.confidence_0_1.to_bits(),
            r.send_time.confidence_0_1.to_bits()
        );
        assert_eq!(l.send_time.best_local_hour, r.send_time.best_local_hour);
        assert_eq!(l.send_time.distribution, r.send_time.distribution);
    }
}

#[test]
fn chunked_cohorts_score_exactly_like_one_batch() {
    let rows: Vec<_> = (0..3_000).map(profile).collect();
    let (model, whole) = score_profiles(&rows, None);
    for chunk in [1, 7, 1_000, 2_999] {
        let mut builder = CohortBuilder::default();
        for part in rows.chunks(chunk) {
            builder.push(part);
        }
        let cohort = builder.finish(None);
        assert_eq!(cohort.model, model);
        assert_eq!(cohort.calibration_rows, cohort.fitting_rows);
        let scored: Vec<_> = rows
            .chunks(chunk)
            .flat_map(|part| cohort.score(part))
            .collect();
        same_scores(&scored, &whole);
    }
    let hours: Vec<_> = rows.iter().map(|r| r.local_hours).collect();
    let prior = std::array::from_fn(|h| hours.iter().map(|row| row[h]).sum());
    for (expected, score) in score_send_time_affinity_batch(&hours, prior)
        .iter()
        .zip(&whole)
    {
        assert_eq!(expected.distribution, score.send_time.distribution);
    }
    let rfm: Vec<_> = rows.iter().map(|r| r.rfm).collect();
    assert_eq!(
        score_rfm_batch(&rfm),
        whole.iter().map(|s| s.rfm).collect::<Vec<_>>()
    );
}

#[test]
fn large_cohorts_calibrate_on_an_order_independent_stratified_sample() {
    let rows: Vec<_> = (0..45_000).map(|i| profile(i).clv).collect();
    let sample = calibration_sample(&rows);
    assert_eq!(sample.len(), MAX_CALIBRATION_ROWS);
    let mut reversed = rows.clone();
    reversed.reverse();
    let model = calibrate_from_sample(&rows);
    assert_eq!(calibrate(&sample), model);
    assert_eq!(calibrate_from_sample(&reversed), model);
    assert_ne!(model, Model::default());
    assert_eq!(calibration_sample(&rows[..500]).len(), 500);
}

fn arm(profiles: f64, converters: f64, net_revenue: f64, net_revenue_variance: f64) -> ArmStats {
    ArmStats {
        profiles,
        converters,
        net_revenue,
        net_revenue_variance,
    }
}

#[test]
fn holdout_lift_matches_closed_form_tests() {
    // 120/1000 against 90/1000 converts: pooled z = 0.03 / sqrt(0.105 * 0.895 * 0.002).
    let lift = compute_holdout_lift(
        arm(1000., 120., 600_000., 1e6),
        arm(1000., 90., 450_000., 1e6),
        100.,
    );
    close(lift.conversion_lift.unwrap(), 0.03, 1e-15);
    close(lift.conversion_relative_lift_pct.unwrap(), 100. / 3., 1e-12);
    close(
        lift.conversion_z.unwrap(),
        0.03 / (0.105_f64 * 0.895 * 0.002).sqrt(),
        1e-12,
    );
    // erfc(z / sqrt 2) from the Taylor series of erf.
    close(
        lift.conversion_p_value.unwrap(),
        0.028_650_240_398_448_43,
        1e-12,
    );
    assert!(lift.conversion_significant);
    let (low, high) = lift.conversion_ci95.unwrap();
    close(
        high - low,
        2. * 1.959963984540054 * (0.12_f64 * 0.88 / 1000. + 0.09 * 0.91 / 1000.).sqrt(),
        1e-12,
    );
    // Equal variances and sizes: Welch df = 2(n - 1); t = 150 / sqrt(2000).
    close(lift.revenue_per_user_lift.unwrap(), 150., 1e-12);
    close(lift.revenue_per_user_df.unwrap(), 1998., 1e-9);
    close(
        lift.revenue_per_user_t.unwrap(),
        150. / 2000_f64.sqrt(),
        1e-12,
    );
    let p = lift.revenue_per_user_p_value.unwrap();
    assert!(p > 7e-4 && p < 9e-4, "{p}");
    let (low, high) = lift.revenue_per_user_ci95.unwrap();
    // t(0.975, 1998) = 1.961152...
    close((high - low) / 2. / 2000_f64.sqrt(), 1.961_152, 1e-5);
    assert!(lift.revenue_per_user_significant);
    close(lift.incremental_net_revenue.unwrap(), 150_000., 1e-9);
    assert!(!lift.insufficient_sample);

    let small = compute_holdout_lift(arm(40., 20., 4000., 1e4), arm(40., 2., 200., 1e3), 100.);
    assert!(small.insufficient_sample);
    assert!(small.conversion_p_value.unwrap() < 0.05);
    assert!(!small.conversion_significant && !small.revenue_per_user_significant);

    let empty = compute_holdout_lift(arm(0., 0., 0., 0.), arm(10., 1., 5., 1.), 2.);
    assert_eq!(empty.conversion_lift, None);
    assert_eq!(empty.revenue_per_user_p_value, None);
    let flat = compute_holdout_lift(arm(5., 0., 0., 0.), arm(5., 0., 0., 0.), 2.);
    assert_eq!(flat.conversion_p_value, Some(1.));
    assert_eq!(flat.revenue_per_user_p_value, Some(1.));
    assert_eq!(flat.revenue_per_user_ci95, Some((0., 0.)));
    let hostile = compute_holdout_lift(
        arm(f64::NAN, 9., f64::INFINITY, -1.),
        arm(3., 9., 1., f64::NAN),
        f64::NAN,
    );
    assert_eq!(hostile.treatment_conversion_rate, None);
    assert_eq!(hostile.holdout_conversion_rate, Some(1.));
}

#[test]
fn advanced_holdout_lift_supports_cuped_msprt_and_srm() {
    // High pre/post correlation (r = 0.8 => 64% variance reduction).
    let t = arm(500., 90., 550_000., 1_000_000.);
    let h = arm(500., 70., 500_000., 1_000_000.);
    let cuped_in = CupedCovariates {
        treatment_pre_mean: 900.,
        holdout_pre_mean: 900.,
        treatment_pre_variance: 1_000_000.,
        holdout_pre_variance: 1_000_000.,
        treatment_covariance: 800_000.,
        holdout_covariance: 800_000.,
    };
    let adv = compute_advanced_holdout_lift(
        t,
        h,
        AdvancedLiftOptions {
            min_profiles_per_arm: 100.,
            cuped: Some(cuped_in),
            expected_holdout_share: Some(0.5),
            sequential_alpha: Some(0.05),
            conversion_mixing_variance: None,
            revenue_mixing_variance: None,
        },
    );
    let srm = adv.srm.unwrap();
    assert!(!srm.detected);
    close(srm.chi_squared, 0., 1e-12);
    close(srm.p_value, 1., 1e-12);

    let cuped = adv.cuped.unwrap();
    close(cuped.theta, 0.8, 1e-12);
    close(cuped.variance_reduction_pct, 64., 1e-9);
    close(cuped.adjusted_lift, 100., 1e-12);
    assert!(cuped.adjusted_p_value < adv.base.revenue_per_user_p_value.unwrap());
    assert!(cuped.adjusted_significant);

    // mSPRT duality: p < alpha iff 0 is strictly outside the confidence sequence.
    let seq_rev = adv.sequential_revenue.unwrap();
    assert!(seq_rev.always_valid_p_value > 0. && seq_rev.always_valid_p_value <= 1.);
    assert_eq!(
        seq_rev.always_valid_p_value < 0.05,
        seq_rev.confidence_sequence.0 > 0. || seq_rev.confidence_sequence.1 < 0.
    );

    // Severe SRM (600 vs 400 when 50/50 expected => chi2 = 40, p < 1e-9) fires and suppresses significance.
    let skewed = compute_advanced_holdout_lift(
        arm(600., 150., 600_000., 1_000_000.),
        arm(400., 40., 200_000., 1_000_000.),
        AdvancedLiftOptions {
            min_profiles_per_arm: 100.,
            cuped: Some(cuped_in),
            expected_holdout_share: Some(0.5),
            sequential_alpha: Some(0.05),
            conversion_mixing_variance: None,
            revenue_mixing_variance: None,
        },
    );
    let srm_bad = skewed.srm.unwrap();
    close(srm_bad.chi_squared, 40., 1e-12);
    assert!(srm_bad.p_value < 1e-9);
    assert!(srm_bad.detected);
    assert!(!skewed.base.conversion_significant);
    assert!(!skewed.base.revenue_per_user_significant);
    assert!(!skewed.cuped.unwrap().adjusted_significant);
    assert!(!skewed.sequential_revenue.unwrap().significant);

    // Impossible covariance exceeding Cauchy-Schwarz bound clamps safely to zero adjusted variance without NaN.
    let clamped = compute_advanced_holdout_lift(
        arm(200., 20., 100_000., 500_000.),
        arm(200., 20., 100_000., 500_000.),
        AdvancedLiftOptions {
            min_profiles_per_arm: 100.,
            cuped: Some(cuped_in),
            expected_holdout_share: Some(0.5),
            sequential_alpha: Some(0.05),
            conversion_mixing_variance: None,
            revenue_mixing_variance: None,
        },
    );
    close(clamped.cuped.unwrap().variance_reduction_pct, 100., 1e-9);
    assert_eq!(clamped.sequential_revenue, None);
}

#[test]
fn holdout_lift_and_advanced_resist_extreme_scale_overflow_and_false_positives() {
    // 1. Welch df with 1e200 variance must rescale cleanly instead of overflowing to NaN.
    let huge = compute_holdout_lift(
        arm(500., 50., 500_000., 1e200),
        arm(500., 50., 450_000., 1e200),
        100.,
    );
    close(huge.revenue_per_user_df.unwrap(), 998., 1e-9);
    assert!(huge.revenue_per_user_p_value.unwrap().is_finite());
    assert!(!huge.revenue_per_user_significant);
    let (low, high) = huge.revenue_per_user_ci95.unwrap();
    assert!(low.is_finite() && high.is_finite());

    // Welch df with 1e-300 variance must not underflow to 0/0 = NaN.
    let tiny = compute_holdout_lift(
        arm(500., 50., 500., 1e-300),
        arm(500., 50., 500., 1e-300),
        100.,
    );
    close(tiny.revenue_per_user_df.unwrap(), 998., 1e-9);
    close(tiny.revenue_per_user_p_value.unwrap(), 1., 1e-12);

    // 2. CUPED extreme scale: var_y = 1e20, var_x = 1e-300, cov = 0.8e-140 (theta = 0.8e160; theta^2 overflows if left-associated).
    let extreme_cuped = compute_advanced_holdout_lift(
        arm(500., 50., 500_000., 1e20),
        arm(500., 50., 450_000., 1e20),
        AdvancedLiftOptions {
            min_profiles_per_arm: 100.,
            cuped: Some(CupedCovariates {
                treatment_pre_mean: 100.,
                holdout_pre_mean: 100.,
                treatment_pre_variance: 1e-300,
                holdout_pre_variance: 1e-300,
                treatment_covariance: 0.8e-140,
                holdout_covariance: 0.8e-140,
            }),
            expected_holdout_share: Some(0.5),
            sequential_alpha: Some(0.05),
            conversion_mixing_variance: None,
            revenue_mixing_variance: None,
        },
    );
    let c = extreme_cuped
        .cuped
        .expect("right-associated theta*(theta*var_x) stays finite");
    close(c.theta, 0.8e160, 1e148);
    close(c.variance_reduction_pct, 64., 1e-6);
    close(c.adjusted_df, 998., 1e-9);
    assert!(c.adjusted_p_value.is_finite());
    assert!(!c.adjusted_significant);

    // CUPED with one zero pre-variance arm must not compute Inf * 0 = NaN and enter constant-arm significance.
    let zero_arm_x = compute_advanced_holdout_lift(
        arm(500., 50., 500_000., 1e20),
        arm(500., 50., 450_000., 1e20),
        AdvancedLiftOptions {
            min_profiles_per_arm: 100.,
            cuped: Some(CupedCovariates {
                treatment_pre_mean: 100.,
                holdout_pre_mean: 100.,
                treatment_pre_variance: 1e-300,
                holdout_pre_variance: 0.,
                treatment_covariance: 1e-140,
                holdout_covariance: 0.,
            }),
            ..Default::default()
        },
    );
    let cz = zero_arm_x.cuped.unwrap();
    assert!(cz.adjusted_df.is_finite() && cz.adjusted_p_value.is_finite());
    assert!(!cz.adjusted_significant);

    // CUPED when adjusted_lift overflows to -Inf must return None (never constant-arm false-positive significance).
    let overflow_lift = compute_advanced_holdout_lift(
        arm(500., 50., 500_000., 1e20),
        arm(500., 50., 450_000., 1e20),
        AdvancedLiftOptions {
            min_profiles_per_arm: 100.,
            cuped: Some(CupedCovariates {
                treatment_pre_mean: 1e200,
                holdout_pre_mean: 0.,
                treatment_pre_variance: 1e-300,
                holdout_pre_variance: 1e-300,
                treatment_covariance: 0.8e-140,
                holdout_covariance: 0.8e-140,
            }),
            ..Default::default()
        },
    );
    assert_eq!(overflow_lift.cuped, None);

    // 3. mSPRT with 1e200 variance stays finite and never overflows to NaN/Inf.
    let msprt_huge = compute_advanced_holdout_lift(
        arm(500., 50., 5e102, 1e200),
        arm(500., 50., 0., 1e200),
        AdvancedLiftOptions {
            min_profiles_per_arm: 100.,
            revenue_mixing_variance: Some(1e200),
            ..Default::default()
        },
    );
    let sh = msprt_huge
        .sequential_revenue
        .expect("1e200 mSPRT must be finite");
    assert!(sh.always_valid_p_value.is_finite() && (0. ..=1.).contains(&sh.always_valid_p_value));
    assert!(sh.confidence_sequence.0.is_finite() && sh.confidence_sequence.1.is_finite());

    // mSPRT with 1e-300 variance stays finite and accurate.
    let msprt_tiny = compute_advanced_holdout_lift(
        arm(500., 50., 5e-147, 1e-297),
        arm(500., 50., 0., 1e-297),
        AdvancedLiftOptions {
            min_profiles_per_arm: 100.,
            revenue_mixing_variance: Some(1e-300),
            ..Default::default()
        },
    );
    let st = msprt_tiny
        .sequential_revenue
        .expect("1e-300 mSPRT must be finite");
    assert!(st.always_valid_p_value.is_finite() && (0. ..=1.).contains(&st.always_valid_p_value));
    assert!(st.confidence_sequence.0.is_finite() && st.confidence_sequence.1.is_finite());

    // mSPRT when variance/mixing ratio overflows half_width cleanly returns None instead of Inf.
    let msprt_overflow = compute_advanced_holdout_lift(
        arm(500., 50., 500_000., 1e200),
        arm(500., 50., 450_000., 1e200),
        AdvancedLiftOptions {
            min_profiles_per_arm: 100.,
            revenue_mixing_variance: Some(1e-300),
            ..Default::default()
        },
    );
    assert_eq!(msprt_overflow.sequential_revenue, None);
}
