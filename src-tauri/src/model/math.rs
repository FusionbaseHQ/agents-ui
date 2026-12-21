//! Column-major transforms shared by import, animation and the GPU upload.
pub(super) type Vec3 = [f32; 3];
pub(super) type Mat4 = [f32; 16];
pub(super) const IDENTITY: Mat4 = [
    1., 0., 0., 0., 0., 1., 0., 0., 0., 0., 1., 0., 0., 0., 0., 1.,
];

pub(super) fn sub(a: Vec3, b: Vec3) -> Vec3 {
    std::array::from_fn(|i| a[i] - b[i])
}

pub(super) fn cross(a: Vec3, b: Vec3) -> Vec3 {
    [
        a[1] * b[2] - a[2] * b[1],
        a[2] * b[0] - a[0] * b[2],
        a[0] * b[1] - a[1] * b[0],
    ]
}

pub(super) fn normalize<const N: usize>(v: [f32; N], fallback: [f32; N]) -> [f32; N] {
    let len = v.iter().map(|x| x * x).sum::<f32>().sqrt();
    if len.is_finite() && len > f32::MIN_POSITIVE {
        v.map(|x| x / len)
    } else {
        fallback
    }
}

pub(super) fn multiply(a: &Mat4, b: &Mat4) -> Mat4 {
    std::array::from_fn(|i| {
        let r = i % 4;
        let c = i - r;
        a[r] * b[c] + a[r + 4] * b[c + 1] + a[r + 8] * b[c + 2] + a[r + 12] * b[c + 3]
    })
}

pub(super) fn point(m: &Mat4, p: Vec3) -> Vec3 {
    std::array::from_fn(|i| m[i] * p[0] + m[i + 4] * p[1] + m[i + 8] * p[2] + m[i + 12])
}

#[derive(Clone, Copy)]
pub(super) struct Transform {
    pub translation: Vec3,
    pub rotation: [f32; 4],
    pub scale: Vec3,
}

impl Default for Transform {
    fn default() -> Self {
        Self {
            translation: [0.; 3],
            rotation: [0., 0., 0., 1.],
            scale: [1.; 3],
        }
    }
}

impl Transform {
    pub fn matrix(self) -> Mat4 {
        let [x, y, z, w] = normalize(self.rotation, [0., 0., 0., 1.]);
        let [sx, sy, sz] = self.scale;
        let [a, b, c] = self.translation;
        [
            (1. - 2. * (y * y + z * z)) * sx,
            2. * (x * y + z * w) * sx,
            2. * (x * z - y * w) * sx,
            0.,
            2. * (x * y - z * w) * sy,
            (1. - 2. * (x * x + z * z)) * sy,
            2. * (y * z + x * w) * sy,
            0.,
            2. * (x * z + y * w) * sz,
            2. * (y * z - x * w) * sz,
            (1. - 2. * (x * x + y * y)) * sz,
            0.,
            a,
            b,
            c,
            1.,
        ]
    }
}

pub(super) fn slerp(a: &[f32], b: &[f32], t: f32) -> [f32; 4] {
    let dot: f32 = a.iter().zip(b).map(|(x, y)| x * y).sum();
    let sign = if dot < 0. { -1. } else { 1. };
    let (a_weight, b_weight) = if dot.abs() > 0.9995 {
        (1. - t, t)
    } else {
        let angle = dot.abs().acos();
        (
            ((1. - t) * angle).sin() / angle.sin(),
            (t * angle).sin() / angle.sin(),
        )
    };
    normalize(
        std::array::from_fn(|i| a[i] * a_weight + b[i] * b_weight * sign),
        [0., 0., 0., 1.],
    )
}
