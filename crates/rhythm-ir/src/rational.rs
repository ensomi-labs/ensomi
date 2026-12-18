// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Ensomi Labs

//! Bounded exact rational time (`ExactUs`, `den <= 100_000`) and beat (`Rational`, `den <= 10_000`)
//! arithmetic backed by overflow-safe reduced `i128` intermediate math (`Frac128`).

use serde::de::{self, MapAccess, SeqAccess, Visitor};
use serde::ser::SerializeMap;
use serde::{Deserialize, Deserializer, Serialize, Serializer};
use std::cmp::Ordering;
use std::fmt;
use std::ops::{Add, Div, Mul, Neg, Sub};

pub const MAX_EXACT_US_DEN: u32 = 100_000;
pub const MAX_Q_DEN: u32 = 10_000;
pub const JS_MAX_SAFE_INT: i64 = (1i64 << 53) - 1;
pub const DEFAULT_SR: i64 = 44_100;

pub const fn gcd_u128(mut a: u128, mut b: u128) -> u128 {
    while b != 0 {
        let r = a % b;
        a = b;
        b = r;
    }
    a
}

pub const fn gcd_u64(mut a: u64, mut b: u64) -> u64 {
    while b != 0 {
        let r = a % b;
        a = b;
        b = r;
    }
    a
}

pub fn floor_half_up_f64(x: f64) -> i64 {
    (x + 0.5).floor() as i64
}

pub fn us_to_sample(t_us: i64, sr: i64) -> i64 {
    Frac128::new(i128::from(t_us) * i128::from(sr), 1_000_000).floor_half_up()
}

/// Exact reduced `i128` rational (`den >= 1`) for intermediate curve and coordinate arithmetic.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Hash)]
pub struct Frac128 {
    pub num: i128,
    pub den: i128,
}

impl Frac128 {
    pub const ZERO: Self = Self { num: 0, den: 1 };
    pub const ONE: Self = Self { num: 1, den: 1 };

    pub fn new(mut num: i128, mut den: i128) -> Self {
        assert!(den != 0, "Frac128 denominator cannot be zero");
        if den < 0 {
            num = -num;
            den = -den;
        }
        if num == 0 {
            return Self::ZERO;
        }
        let g = gcd_u128(num.unsigned_abs(), den as u128) as i128;
        Self {
            num: num / g,
            den: den / g,
        }
    }

    pub const fn from_int(n: i64) -> Self {
        Self {
            num: n as i128,
            den: 1,
        }
    }

    pub fn floor_half_up(self) -> i64 {
        (2 * self.num + self.den)
            .div_euclid(2 * self.den)
            .clamp(i128::from(i64::MIN), i128::from(i64::MAX)) as i64
    }

    pub fn floor_i64(self) -> i64 {
        self.num
            .div_euclid(self.den)
            .clamp(i128::from(i64::MIN), i128::from(i64::MAX)) as i64
    }

    pub fn ceil_i64(self) -> i64 {
        (-((-self.num).div_euclid(self.den))).clamp(i128::from(i64::MIN), i128::from(i64::MAX))
            as i64
    }

    pub fn to_f64(self) -> f64 {
        (self.num as f64) / (self.den as f64)
    }

    /// Exact continued-fraction `limit_denominator` matching Python `Fraction.limit_denominator`.
    pub fn limit_denominator(self, max_den: u32) -> Self {
        let max_d = i128::from(max_den.max(1));
        if self.den <= max_d {
            return self;
        }
        let int_part = self.num.div_euclid(self.den);
        let rem = self.num.rem_euclid(self.den);
        let (mut p0, mut q0, mut p1, mut q1) = (0i128, 1i128, 1i128, 0i128);
        let (mut n, mut d) = (rem, self.den);
        loop {
            let a = n.div_euclid(d);
            let q2 = q0 + a * q1;
            if q2 > max_d {
                break;
            }
            let p2 = p0 + a * p1;
            p0 = p1;
            q0 = q1;
            p1 = p2;
            q1 = q2;
            let next_rem = n.rem_euclid(d);
            if next_rem == 0 {
                break;
            }
            n = d;
            d = next_rem;
        }
        let k = (max_d - q0).div_euclid(q1);
        let bp = p0 + k * p1;
        let bq = q0 + k * q1;
        let lhs = (p1 * self.den - rem * q1).abs() * bq;
        let rhs = (bp * self.den - rem * bq).abs() * q1;
        let (fp, fq) = if lhs <= rhs { (p1, q1) } else { (bp, bq) };
        Self::new(int_part * fq + fp, fq)
    }

    /// Converts an IEEE-754 `f64` to its exact dyadic rational and runs `limit_denominator(max_den)`.
    pub fn from_f64_quantized(v: f64, max_den: u32) -> Result<Self, String> {
        if !v.is_finite() {
            return Err(format!("Non-finite float: {v}"));
        }
        if v == 0.0 {
            return Ok(Self::ZERO);
        }
        let bits = v.to_bits();
        let sign: i128 = if (bits >> 63) != 0 { -1 } else { 1 };
        let exp_bits = ((bits >> 52) & 0x7ff) as i32;
        let mant_bits = (bits & ((1u64 << 52) - 1)) as i128;
        let (mant, exp2) = if exp_bits == 0 {
            (mant_bits, -1022 - 52)
        } else {
            (mant_bits | (1i128 << 52), exp_bits - 1023 - 52)
        };
        if exp2 >= 0 {
            if exp2 > 62 {
                return Err(format!("Float magnitude exceeds i64 bounds: {v}"));
            }
            Ok(Self::new(sign * (mant << exp2), 1))
        } else {
            let shift = (-exp2) as u32;
            if shift <= 120 {
                Ok(Self::new(sign * mant, 1i128 << shift).limit_denominator(max_den))
            } else {
                Ok(Self::ZERO)
            }
        }
    }
}

impl Ord for Frac128 {
    fn cmp(&self, other: &Self) -> Ordering {
        if self.num == other.num && self.den == other.den {
            return Ordering::Equal;
        }
        let mut a_n = self.num;
        let mut a_d = self.den;
        let mut b_n = other.num;
        let mut b_d = other.den;
        let mut flip = false;
        loop {
            let qa = a_n.div_euclid(a_d);
            let qb = b_n.div_euclid(b_d);
            if qa != qb {
                return if flip { qb.cmp(&qa) } else { qa.cmp(&qb) };
            }
            let ra = a_n.rem_euclid(a_d);
            let rb = b_n.rem_euclid(b_d);
            if ra == 0 || rb == 0 {
                let ord = ra.cmp(&rb);
                return if flip { ord.reverse() } else { ord };
            }
            a_n = a_d;
            a_d = ra;
            b_n = b_d;
            b_d = rb;
            flip = !flip;
        }
    }
}

impl PartialOrd for Frac128 {
    fn partial_cmp(&self, other: &Self) -> Option<Ordering> {
        Some(self.cmp(other))
    }
}

impl Add for Frac128 {
    type Output = Self;
    fn add(self, rhs: Self) -> Self {
        let g = gcd_u128(self.den as u128, rhs.den as u128) as i128;
        let ad = self.den / g;
        let bd = rhs.den / g;
        Self::new(self.num * bd + rhs.num * ad, ad * rhs.den)
    }
}

impl Sub for Frac128 {
    type Output = Self;
    fn sub(self, rhs: Self) -> Self {
        let g = gcd_u128(self.den as u128, rhs.den as u128) as i128;
        let ad = self.den / g;
        let bd = rhs.den / g;
        Self::new(self.num * bd - rhs.num * ad, ad * rhs.den)
    }
}

impl Mul for Frac128 {
    type Output = Self;
    fn mul(self, rhs: Self) -> Self {
        if self.num == 0 || rhs.num == 0 {
            return Self::ZERO;
        }
        let g1 = gcd_u128(self.num.unsigned_abs(), rhs.den as u128) as i128;
        let g2 = gcd_u128(rhs.num.unsigned_abs(), self.den as u128) as i128;
        Self {
            num: (self.num / g1) * (rhs.num / g2),
            den: (self.den / g2) * (rhs.den / g1),
        }
    }
}

impl Div for Frac128 {
    type Output = Self;
    fn div(self, rhs: Self) -> Self {
        assert!(rhs.num != 0, "Frac128 division by zero");
        let inv = if rhs.num < 0 {
            Self {
                num: -rhs.den,
                den: -rhs.num,
            }
        } else {
            Self {
                num: rhs.den,
                den: rhs.num,
            }
        };
        self * inv
    }
}

impl Neg for Frac128 {
    type Output = Self;
    fn neg(self) -> Self {
        Self {
            num: -self.num,
            den: self.den,
        }
    }
}

macro_rules! define_bounded_rational {
    ($Name:ident, $MAX_DEN:expr) => {
        #[derive(Debug, Clone, Copy, PartialEq, Eq, Hash)]
        pub struct $Name {
            num: i64,
            den: u32,
        }

        impl $Name {
            pub const ZERO: Self = Self { num: 0, den: 1 };
            pub const ONE: Self = Self { num: 1, den: 1 };
            pub const MAX_DEN: u32 = $MAX_DEN;

            pub const fn from_int(n: i64) -> Self {
                Self { num: n, den: 1 }
            }

            /// Reduced construction preserving raw denominator (so `validate` can reject `den > MAX_DEN`).
            pub fn new_raw(mut num: i64, mut den: i64) -> Result<Self, String> {
                if den == 0 {
                    return Err("Rational denominator cannot be zero".to_string());
                }
                if den < 0 {
                    num = num
                        .checked_neg()
                        .ok_or_else(|| "Rational numerator negation overflow".to_string())?;
                    den = den
                        .checked_neg()
                        .ok_or_else(|| "Rational denominator negation overflow".to_string())?;
                }
                if num == 0 {
                    return Ok(Self::ZERO);
                }
                let g = gcd_u64(num.unsigned_abs(), den as u64);
                let rn = num / (g as i64);
                let rd = u32::try_from((den as u64) / g)
                    .map_err(|_| format!("Rational denominator {den} overflows u32"))?;
                Ok(Self { num: rn, den: rd })
            }

            /// Construction with `limit_denominator(MAX_DEN)` quantization.
            pub fn new(num: i64, den: i64) -> Result<Self, String> {
                if den == 0 {
                    return Err("Rational denominator cannot be zero".to_string());
                }
                Self::from_frac_bounded(Frac128::new(i128::from(num), i128::from(den)))
            }

            pub fn from_frac_bounded(f: Frac128) -> Result<Self, String> {
                let q = f.limit_denominator($MAX_DEN);
                let num = i64::try_from(q.num)
                    .map_err(|_| format!("Rational numerator {} overflows i64", q.num))?;
                let den = u32::try_from(q.den)
                    .map_err(|_| format!("Rational denominator {} overflows u32", q.den))?;
                Ok(Self { num, den })
            }

            pub fn from_f64_bounded(v: f64) -> Result<Self, String> {
                let f = Frac128::from_f64_quantized(v, $MAX_DEN)?;
                Self::from_frac_bounded(f)
            }

            pub const fn num(self) -> i64 {
                self.num
            }

            pub const fn den(self) -> u32 {
                self.den
            }

            pub const fn is_zero(self) -> bool {
                self.num == 0
            }

            pub const fn is_one(self) -> bool {
                self.num == 1 && self.den == 1
            }

            pub const fn is_integer(self) -> bool {
                self.den == 1
            }

            pub const fn to_frac128(self) -> Frac128 {
                Frac128 {
                    num: self.num as i128,
                    den: self.den as i128,
                }
            }

            pub fn to_f64(self) -> f64 {
                (self.num as f64) / f64::from(self.den)
            }

            pub fn floor_half_up(self) -> i64 {
                self.to_frac128().floor_half_up()
            }

            pub fn floor_i64(self) -> i64 {
                self.to_frac128().floor_i64()
            }

            pub fn ceil_i64(self) -> i64 {
                self.to_frac128().ceil_i64()
            }
        }

        impl Default for $Name {
            fn default() -> Self {
                Self::ZERO
            }
        }

        impl Ord for $Name {
            fn cmp(&self, other: &Self) -> Ordering {
                self.to_frac128().cmp(&other.to_frac128())
            }
        }

        impl PartialOrd for $Name {
            fn partial_cmp(&self, other: &Self) -> Option<Ordering> {
                Some(self.cmp(other))
            }
        }

        impl fmt::Display for $Name {
            fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
                if self.den == 1 {
                    write!(f, "{}", self.num)
                } else {
                    write!(f, "{}/{}", self.num, self.den)
                }
            }
        }

        impl Serialize for $Name {
            fn serialize<S: Serializer>(&self, serializer: S) -> Result<S::Ok, S::Error> {
                if self.den == 1 {
                    serializer.serialize_i64(self.num)
                } else {
                    let mut map = serializer.serialize_map(Some(2))?;
                    map.serialize_entry("num", &self.num)?;
                    map.serialize_entry("den", &self.den)?;
                    map.end()
                }
            }
        }

        impl<'de> Deserialize<'de> for $Name {
            fn deserialize<D: Deserializer<'de>>(deserializer: D) -> Result<Self, D::Error> {
                struct RatVisitor;

                impl<'de> Visitor<'de> for RatVisitor {
                    type Value = $Name;

                    fn expecting(&self, formatter: &mut fmt::Formatter<'_>) -> fmt::Result {
                        formatter.write_str(
                            "an integer, float, [num, den], or {\"num\": i64, \"den\": u32}",
                        )
                    }

                    fn visit_i64<E: de::Error>(self, v: i64) -> Result<Self::Value, E> {
                        Ok($Name::from_int(v))
                    }

                    fn visit_u64<E: de::Error>(self, v: u64) -> Result<Self::Value, E> {
                        let n = i64::try_from(v).map_err(E::custom)?;
                        Ok($Name::from_int(n))
                    }

                    fn visit_f64<E: de::Error>(self, v: f64) -> Result<Self::Value, E> {
                        $Name::from_f64_bounded(v).map_err(E::custom)
                    }

                    fn visit_seq<A: SeqAccess<'de>>(
                        self,
                        mut seq: A,
                    ) -> Result<Self::Value, A::Error> {
                        let num: i64 = seq
                            .next_element()?
                            .ok_or_else(|| de::Error::invalid_length(0, &self))?;
                        let den: i64 = seq
                            .next_element()?
                            .ok_or_else(|| de::Error::invalid_length(1, &self))?;
                        $Name::new_raw(num, den).map_err(de::Error::custom)
                    }

                    fn visit_map<M: MapAccess<'de>>(
                        self,
                        mut map: M,
                    ) -> Result<Self::Value, M::Error> {
                        let mut num: Option<i64> = None;
                        let mut den: Option<i64> = None;
                        while let Some(key) = map.next_key::<String>()? {
                            match key.as_str() {
                                "num" => num = Some(map.next_value()?),
                                "den" => den = Some(map.next_value()?),
                                other => {
                                    return Err(de::Error::unknown_field(other, &["num", "den"]));
                                }
                            }
                        }
                        let n = num.ok_or_else(|| de::Error::missing_field("num"))?;
                        let d = den.ok_or_else(|| de::Error::missing_field("den"))?;
                        $Name::new_raw(n, d).map_err(de::Error::custom)
                    }
                }

                deserializer.deserialize_any(RatVisitor)
            }
        }
    };
}

define_bounded_rational!(ExactUs, MAX_EXACT_US_DEN);
define_bounded_rational!(Rational, MAX_Q_DEN);

impl ExactUs {
    /// Exact integer microsecond translation `ExactUs(n, d) + delta = ExactUs(n + delta*d, d)`.
    /// Clamps numerator to `[i64::MIN, i64::MAX]` on extreme `delta_us` so overflow never wraps sign.
    pub fn shifted(self, delta_us: i64) -> Self {
        let next = i128::from(self.num) + i128::from(delta_us) * i128::from(self.den);
        Self {
            num: next.clamp(i128::from(i64::MIN), i128::from(i64::MAX)) as i64,
            den: self.den,
        }
    }
}

pub(crate) fn frac_rem_euclid(a: Frac128, m: Frac128) -> Frac128 {
    if m.num <= 0 {
        return Frac128::ZERO;
    }
    let q = a / m;
    a - m * Frac128 {
        num: q.num.div_euclid(q.den),
        den: 1,
    }
}

pub(crate) fn rat_rem_euclid(a: Rational, m: Rational) -> Rational {
    Rational::from_frac_bounded(frac_rem_euclid(a.to_frac128(), m.to_frac128()))
        .unwrap_or(Rational::ZERO)
}
