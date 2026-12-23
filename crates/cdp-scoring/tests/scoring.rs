use archway_cdp_scoring::*;

fn close(actual: f64, expected: f64, tolerance: f64) {
    assert!(
        (actual - expected).abs() <= tolerance,
        "{actual} != {expected}"
    );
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
    close(scores[1].predicted_aov, 4. * (10. + 2. * 30.) / (4. * 2. + 3. - 1.), 1e-12);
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
    close(score.predicted_aov, 4.2 * (7.3 + 3. * 14.2) / (4.2 * 3. + 2.8 - 1.), 1e-12);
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
