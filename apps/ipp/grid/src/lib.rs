//! IPP desktop lattice. A cell is one metre horizontally and four ticks vertically.
//! Only the final mesh builder uses fractional offsets for strokes and light spill.
use serde::Deserialize;
use wasm_bindgen::prelude::*;

type Vec3 = [f32; 3];

#[derive(Clone, Copy, Debug, Eq, PartialEq)]
struct Point([i32; 3]);

impl Point {
    fn snap(mut v: Vec3) -> Result<Self, String> {
        if v.iter().any(|n| !n.is_finite() || n.abs() > 8192.) {
            return Err("Grid coordinate out of range".into());
        }
        v[1] *= 4.;
        Ok(Self(v.map(|n| n.round() as i32)))
    }

    fn world(self) -> Vec3 {
        let [x, y, z] = self.0;
        [x as f32, y as f32 * 0.25, z as f32]
    }
}

#[derive(Clone, Copy, Deserialize)]
struct Bounds {
    at: Vec3,
    size: Vec3,
}

impl Bounds {
    fn corners(self, pane: bool) -> Result<(Point, Point), String> {
        let low = Point::snap(self.at)?;
        let Point([w, h, d]) = Point::snap(self.size)?;
        if w < 1 || h < 1 || d < 0 || (d == 0) != pane {
            return Err("Expected positive cell dimensions or a zero-depth pane".into());
        }
        let [x, y, z] = low.0;
        Ok((low, Point([x + w, y + h, z + d])))
    }
}

#[derive(Clone, Copy, Deserialize)]
#[serde(rename_all = "lowercase")]
enum Edge {
    Front,
    Right,
    Back,
    Left,
}

impl Edge {
    fn tangent(self) -> (f32, f32) {
        match self {
            Self::Front => (1., 0.),
            Self::Right => (0., -1.),
            Self::Back => (-1., 0.),
            Self::Left => (0., 1.),
        }
    }
}

#[derive(Clone, Copy, Deserialize)]
struct Socket {
    on: Bounds,
    edge: Edge,
    offset: f32,
}

impl Socket {
    fn locate(self) -> Result<(Point, Point), String> {
        let (Point([x, y, z]), Point([r, t, b])) = self.on.corners(false)?;
        let offset = Point::snap([self.offset, 0., 0.])?.0[0];
        let (px, pz, len) = match self.edge {
            Edge::Front => (x + offset, b, r - x),
            Edge::Back => (x + offset, z, r - x),
            Edge::Right => (r, z + offset, b - z),
            Edge::Left => (x, z + offset, b - z),
        };
        if !(0..=len).contains(&offset) {
            return Err("Port outside its edge".into());
        }
        // Both socket centre and the turn onto the supporting plane are lattice points.
        Ok((Point([px, y + (t - y) / 2, pz]), Point([px, y, pz])))
    }
}

fn route(from: Socket, to: Socket, via: &[Vec3]) -> Result<Vec<Point>, String> {
    let (a, start) = from.locate()?;
    let (b, end) = to.locate()?;
    if via.len() > 256 {
        return Err("Too many grid waypoints".into());
    }
    let mut result = vec![a];
    let mut cursor = a;
    let mut advance = |dest: Point| {
        for axis in [0, 2, 1] {
            if cursor.0[axis] != dest.0[axis] {
                cursor.0[axis] = dest.0[axis];
                result.push(cursor);
            }
        }
    };
    advance(start);
    for &v in via {
        advance(Point::snap(v)?)
    }
    advance(end);
    advance(b);
    if result.len() < 2 {
        return Err("Empty connection".into());
    }
    Ok(result)
}

// IPPM v1. The color lanes hold normalized face coordinates and a face tag.
// IPP sorts blended entities by transform origin. In the positive camera
// quadrant anchor each shelf at its far corner, before its occupants, and
// traces at their near corner. Subtract the same pivot from local vertices.
#[derive(Default)]
enum Pivot {
    #[default]
    Center,
    Shelf,
    Track,
}
#[derive(Default)]
struct Mesh {
    pivot: Pivot,
    vertices: Vec<[f32; 6]>,
}

#[wasm_bindgen]
pub struct Geometry {
    bytes: Vec<u8>,
    center: Vec3,
    size: Vec3,
}

#[wasm_bindgen]
impl Geometry {
    pub fn bytes(&self) -> Vec<u8> {
        self.bytes.clone()
    }
    pub fn center(&self) -> Vec<f32> {
        self.center.to_vec()
    }
    pub fn size(&self) -> Vec<f32> {
        self.size.to_vec()
    }
}
impl Mesh {
    fn quad(&mut self, a: Vec3, b: Vec3, c: Vec3, d: Vec3, face: u8) {
        for ([x, y, z], u, v) in [(a, 0., 0.), (b, 1., 0.), (c, 1., 1.), (d, 0., 1.)] {
            self.vertices.push([x, y, z, u, v, face as f32 / 8.]);
        }
    }
    fn finish(self) -> Geometry {
        let mut min = [f32::INFINITY; 3];
        let mut max = [f32::NEG_INFINITY; 3];
        for v in &self.vertices {
            for i in 0..3 {
                min[i] = min[i].min(v[i]);
                max[i] = max[i].max(v[i]);
            }
        }
        let center = match self.pivot {
            Pivot::Center => std::array::from_fn(|i| (min[i] + max[i]) * 0.5),
            Pivot::Shelf => min,
            Pivot::Track => max,
        };
        let size = std::array::from_fn(|i| max[i] - min[i]);
        let n = self.vertices.len();
        let mut bytes = Vec::with_capacity(16 + n * 27);
        bytes.extend(b"IPPM");
        for v in [1, n as u32, (n / 4 * 6) as u32] {
            bytes.extend(v.to_le_bytes());
        }
        for mut v in self.vertices {
            for i in 0..3 {
                v[i] -= center[i];
            }
            for f in v {
                bytes.extend(f.to_le_bytes());
            }
        }
        for i in (0..n as u16).step_by(4) {
            for k in [0, 1, 2, 0, 2, 3] {
                bytes.extend((i + k).to_le_bytes());
            }
        }
        Geometry {
            bytes,
            center,
            size,
        }
    }
    // Faces 4 and 5 carry light from the slab corners down to the
    // supporting plane. Leave the bottom open so the grid shows through.
    fn support(&mut self, bounds: Bounds, below: f32) -> Result<(), String> {
        self.pivot = Pivot::Shelf;
        let (lo, hi) = bounds.corners(false)?;
        let [x, y, z] = lo.world();
        let [r, _, b] = hi.world();
        let foot = Point::snap([0., below, 0.])?.world()[1];
        if foot > y {
            return Err("Supporting plane above shelf bottom".into());
        }
        if foot < y {
            self.quad([r, foot, z], [x, foot, z], [x, y, z], [r, y, z], 4);
            self.quad([x, foot, z], [x, foot, b], [x, y, b], [x, y, z], 5);
            self.quad([r, foot, b], [r, foot, z], [r, y, z], [r, y, b], 5);
            self.quad([x, foot, b], [r, foot, b], [r, y, b], [x, y, b], 4);
        }
        Ok(())
    }
    fn shelf(&mut self, bounds: Bounds, below: f32) -> Result<(), String> {
        self.support(bounds, below)?;
        self.block(bounds, false)
    }
    fn block(&mut self, bounds: Bounds, pane: bool) -> Result<(), String> {
        let (lo, hi) = bounds.corners(pane)?;
        let [x, y, z] = lo.world();
        let [r, t, b] = hi.world();
        if !pane {
            self.quad([r, y, z], [x, y, z], [x, t, z], [r, t, z], 1);
            self.quad([x, y, z], [x, y, b], [x, t, b], [x, t, z], 2);
            self.quad([x, y, z], [r, y, z], [r, y, b], [x, y, b], 3);
            self.quad([r, y, b], [r, y, z], [r, t, z], [r, t, b], 2);
            self.quad([x, t, b], [r, t, b], [r, t, z], [x, t, z], 3);
        }
        self.quad([x, y, b], [r, y, b], [r, t, b], [x, t, b], 1);
        Ok(())
    }
    // The floor of an application, cut into its cells so that each can move
    // on its own. U and V run over the whole face, as in a block. The third
    // color lane packs the face and the cell into 14 bits. IPP takes lanes
    // from 0 to 1 only. The floor is only seen from above, so it has no
    // underside.
    fn tiles(&mut self, bounds: Bounds) -> Result<(), String> {
        let (lo, hi) = bounds.corners(false)?;
        let [x, y, z] = lo.world();
        let [r, t, b] = hi.world();
        let [columns, _, rows] = std::array::from_fn(|i| hi.0[i] - lo.0[i]);
        if columns > 32 || rows > 32 {
            return Err("A floor has at most 32 cells per side".into());
        }
        let (w, d) = (r - x, b - z);
        for row in 0..rows {
            for column in 0..columns {
                let (i, k) = (x + column as f32, z + row as f32);
                let (j, l) = (i + 1., k + 1.);
                let first = self.vertices.len();
                self.quad([i, t, l], [j, t, l], [j, t, k], [i, t, k], 3);
                self.quad([j, y, k], [i, y, k], [i, t, k], [j, t, k], 1);
                self.quad([i, y, l], [j, y, l], [j, t, l], [i, t, l], 1);
                self.quad([i, y, k], [i, y, l], [i, t, l], [i, t, k], 2);
                self.quad([j, y, l], [j, y, k], [j, t, k], [j, t, l], 2);
                let cell = (column + 64 * row) as f32;
                for (n, v) in self.vertices[first..].iter_mut().enumerate() {
                    let [px, _, pz, ..] = *v;
                    v[3] = match n / 4 {
                        1 => (r - px) / w,
                        3 => (pz - z) / d,
                        4 => (b - pz) / d,
                        _ => (px - x) / w,
                    };
                    if n < 4 {
                        v[4] = (b - pz) / d;
                    }
                    v[5] = (v[5] + cell) / 2048.;
                }
            }
        }
        Ok(())
    }
    fn port(&mut self, port: Socket) -> Result<(), String> {
        let (center, _) = port.locate()?;
        let [x, y, z] = center.world();
        let (dx, dz) = port.edge.tangent();
        let face = |u: f32, v: f32| [x + dx * u, y + v, z + dz * u];
        self.quad(
            face(-0.75, -0.75),
            face(0.75, -0.75),
            face(0.75, 0.75),
            face(-0.75, 0.75),
            4,
        );
        Ok(())
    }
    // One cell of a floor's edge, from its upper side down to the ground. V is
    // 0 at the foot. Like a port, it faces away from the floor.
    fn drop(&mut self, port: Socket) -> Result<(), String> {
        let (center, _) = port.locate()?;
        let (_, hi) = port.on.corners(false)?;
        let [x, _, z] = center.world();
        let top = hi.world()[1];
        if top <= 0. {
            return Err("A drop needs a floor above the ground".into());
        }
        let (dx, dz) = port.edge.tangent();
        let at = |u: f32, y: f32| [x + dx * u, y, z + dz * u];
        self.quad(at(-0.5, 0.), at(0.5, 0.), at(0.5, top), at(-0.5, top), 4);
        Ok(())
    }
    fn connection(&mut self, path: &[Point], from: Edge, to: Edge) {
        self.pivot = Pivot::Track;
        let length = |pair: &[Point]| {
            let [x, y, z] = pair[0].world();
            let [r, t, s] = pair[1].world();
            (r - x).abs() + (t - y).abs() + (s - z).abs()
        };
        let total: f32 = path.windows(2).map(length).sum();
        let mut start = 0.;
        for (i, pair) in path.windows(2).enumerate() {
            let len = length(pair);
            let socket = if i == 0 {
                Some(from)
            } else if i + 2 == path.len() {
                Some(to)
            } else {
                None
            };
            self.strip(pair[0], pair[1], start, len, total, socket);
            start += len;
        }
    }
    fn strip(
        &mut self,
        a: Point,
        b: Point,
        start: f32,
        len: f32,
        total: f32,
        socket: Option<Edge>,
    ) {
        let [x, y, z] = a.world();
        let [r, t, s] = b.world();
        let w = 0.46;
        // Terminal strips stay flush with the port. The free vertical strips
        // use a diagonal here so the bounds cover every camera-facing pose.
        let free_drop = y != t && socket.is_none();
        if x != r {
            let (i, j) = (x.min(r) - w, x.max(r) + w);
            self.quad(
                [i, y, z + w],
                [j, y, z + w],
                [j, y, z - w],
                [i, y, z - w],
                6,
            );
        } else if z != s {
            let (i, j) = (z.min(s) - w, z.max(s) + w);
            self.quad(
                [x + w, y, j],
                [x + w, y, i],
                [x - w, y, i],
                [x - w, y, j],
                6,
            );
        } else {
            let (i, j) = (y.min(t) - w, y.max(t) + w);
            let (dx, dz) = socket.map_or((1., -1.), Edge::tangent);
            self.quad(
                [x + w * dx, i, z + w * dz],
                [x + w * dx, j, z + w * dz],
                [x - w * dx, j, z - w * dz],
                [x - w * dx, i, z - w * dz],
                6,
            );
        }
        // The quad's U direction is fixed by winding, not by travel. Pack the
        // U bit and continuous route distance in one color lane. Extrapolate
        // across the caps so socket centres sample exactly 0 and 1. Even on
        // a single quarter-cell run the extra 0.46 m fits in the [-2,3] range.
        let forward = r > x || s < z || t > y;
        for v in self.vertices.iter_mut().rev().take(4) {
            let end = (v[3] == 1.) == forward;
            let along = start + if end { len + w } else { -w };
            v[3] = 0.5 * v[3] + 0.2 + 0.1 * (along / total);
            // V is normally a bit. For a free drop, encode the signed
            // half-width in metres about 0.5 so the vertex shader can rotate
            // the strip and restore its V without a second width constant.
            if free_drop {
                v[4] = if v[4] == 0. { 0.5 - w } else { 0.5 + w };
            }
            v[5] = w / (len + 2. * w);
        }
    }
}

#[derive(Deserialize)]
#[serde(tag = "shape", rename_all = "lowercase")]
enum Shape {
    Support {
        bounds: Bounds,
        below: f32,
    },
    Shelf {
        bounds: Bounds,
        #[serde(default)]
        below: f32,
    },
    Block {
        bounds: Bounds,
    },
    Tiles {
        bounds: Bounds,
    },
    Plane {
        at: Vec3,
        width: f32,
        depth: f32,
    },
    Pane {
        bounds: Bounds,
    },
    Port {
        port: Socket,
    },
    Drop {
        port: Socket,
    },
    Connection {
        from: Socket,
        to: Socket,
        #[serde(default)]
        via: Vec<Vec3>,
    },
}

#[wasm_bindgen]
pub fn geometry(spec: &str) -> Result<Geometry, String> {
    let mut mesh = Mesh::default();
    match serde_json::from_str(spec).map_err(|e| e.to_string())? {
        Shape::Support { bounds, below } => {
            mesh.support(bounds, below)?;
            if mesh.vertices.is_empty() {
                return Err("A support needs a gap below the slab".into());
            }
        }
        Shape::Shelf { bounds, below } => mesh.shelf(bounds, below)?,
        Shape::Block { bounds } => mesh.block(bounds, false)?,
        Shape::Tiles { bounds } => mesh.tiles(bounds)?,
        Shape::Plane { at, width, depth } => {
            // Light received by an existing, horizontal surface. Keep the
            // footprint snapped. Depth bias is applied only at draw time.
            let [x, y, z] = Point::snap(at)?.world();
            let [w, _, d] = Point::snap([width, 0., depth])?.world();
            if w < 1. || d < 1. {
                return Err("A light plane needs positive cell dimensions".into());
            }
            mesh.quad(
                [x, y, z + d],
                [x + w, y, z + d],
                [x + w, y, z],
                [x, y, z],
                3,
            );
        }
        Shape::Pane { bounds } => mesh.block(bounds, true)?,
        Shape::Port { port } => mesh.port(port)?,
        Shape::Drop { port } => mesh.drop(port)?,
        Shape::Connection { from, to, via } => {
            mesh.connection(&route(from, to, &via)?, from.edge, to.edge);
        }
    }
    Ok(mesh.finish())
}

#[cfg(test)]
mod tests {
    use super::*;
    const BASE: Bounds = Bounds {
        at: [-4.1, 1.12, -2.],
        size: [8., 1., 4.],
    };
    const START: Socket = Socket {
        on: BASE,
        edge: Edge::Front,
        offset: 2.,
    };
    #[test]
    fn a_drop_reaches_from_the_top_of_its_floor_to_the_ground() {
        let mut mesh = Mesh::default();
        mesh.drop(START).unwrap();
        let g = mesh.finish();
        let floor = {
            let mut block = Mesh::default();
            block.block(BASE, false).unwrap();
            block.finish()
        };
        let top = floor.center[1] + floor.size[1] / 2.;
        assert_eq!(g.size, [1., top, 0.]);
        assert_eq!(g.center[1], top / 2.);
        assert_eq!(g.center[2], floor.center[2] + floor.size[2] / 2.);
        let sunk = Bounds {
            at: [0., -1., 0.],
            size: [2., 1., 2.],
        };
        assert!(Mesh::default().drop(Socket { on: sunk, ..START }).is_err());
    }
    #[test]
    fn receiving_plane_is_snapped_to_the_actual_surface() {
        let g =
            geometry(r#"{"shape":"plane","at":[-4.1,1.27,0.12],"width":8.2,"depth":2.1}"#).unwrap();
        assert_eq!(g.center(), [0., 1.25, 1.]);
        assert_eq!(g.size(), [8., 0., 2.]);
        assert!(geometry(r#"{"shape":"plane","at":[1,2,3],"width":0.1,"depth":1}"#).is_err());
    }

    #[test]
    fn corner_and_port_share_seams() {
        let (lo, hi) = BASE.corners(false).unwrap();
        assert_eq!(lo.world(), [-4., 1., -2.]);
        assert_eq!(hi.world(), [4., 2., 2.]);
        assert_eq!(START.locate().unwrap().0.world(), [-2., 1.5, 2.]);
        assert_eq!(
            Point::snap([-0.5, -0.125, 0.5]).unwrap().world(),
            [-1., -0.25, 1.]
        );
        for (edge, x, z) in [
            (Edge::Left, -4., 0.),
            (Edge::Right, 4., 0.),
            (Edge::Back, -2., -2.),
        ] {
            assert_eq!(
                Socket { edge, ..START }.locate().unwrap().1.world(),
                [x, 1., z]
            );
        }
    }
    #[test]
    fn shelf_lights_reach_the_support_without_a_bottom_face() {
        for level in 2..=20 {
            let y = (level - 2) as f32 * 0.25;
            let bounds = Bounds {
                at: [-8.98, y, -6.03],
                size: [18., 0.5, 12.],
            };
            let mut mesh = Mesh::default();
            mesh.shelf(bounds, 0.).unwrap();
            if level == 2 {
                assert_eq!(mesh.vertices.len(), 24);
                continue;
            }
            let (lights, slab) = mesh.vertices.split_at(4 * 4);
            assert_eq!(slab.len(), 6 * 4);
            assert!(slab.iter().all(|v| v[1] >= y));
            for quad in lights.as_chunks::<4>().0 {
                for (i, j) in [(0, 3), (1, 2)] {
                    let [x, foot, z, ..] = quad[i];
                    assert_eq!(foot, 0.);
                    assert_eq!(&quad[j][..3], &[x, y, z]);
                    assert!(slab.iter().any(|v| v[..3] == quad[j][..3]));
                    assert_eq!([x.abs(), z.abs()], [9., 6.]);
                }
            }
        }
        let mut stack = Mesh::default();
        stack.shelf(BASE, 0.48).unwrap();
        assert_eq!(stack.finish().center, [-4., 0.5, -2.]);
        assert!(Mesh::default().shelf(BASE, 1.25).is_err());
    }
    #[test]
    fn a_tiled_floor_is_the_same_slab_in_pieces() {
        for (columns, rows) in [(1, 1), (10, 3), (3, 10), (32, 32)] {
            let bounds = Bounds {
                at: [-5., 0.75, 3.],
                size: [columns as f32, 0.5, rows as f32],
            };
            let mut slab = Mesh::default();
            slab.block(bounds, false).unwrap();
            let mut floor = Mesh::default();
            floor.tiles(bounds).unwrap();
            assert_eq!(floor.vertices.len(), columns * rows * 20);
            assert!(floor.vertices.len() <= usize::from(u16::MAX));
            assert!(floor.vertices.iter().all(|v| (0. ..=1.).contains(&v[5])));
            let bits = |v: &[f32; 6]| (v[5] * 16384.) as usize;
            let face = |v: &[f32; 6]| bits(v) % 8;
            let block = |v: &[f32; 6]| (v[5] * 8.) as usize;
            // U and V follow the position as on the block, on every face.
            let [low, high] = [
                bounds.at,
                std::array::from_fn(|i| bounds.at[i] + bounds.size[i]),
            ];
            for quad in slab.vertices.as_chunks::<4>().0 {
                let [a, b, _, d] = quad;
                if block(a) == 3 && a[1] == low[1] {
                    continue;
                }
                let axis = (0..3).find(|&i| quad.iter().all(|v| v[i] == a[i])).unwrap();
                let mut area = 0.;
                for tile in floor.vertices.as_chunks::<4>().0 {
                    if face(&tile[0]) != block(a) || tile[0][axis] != a[axis] {
                        continue;
                    }
                    if tile.iter().any(|v| v[axis] != a[axis]) {
                        continue;
                    }
                    for v in tile {
                        for i in 0..3 {
                            let at = a[i] + v[3] * (b[i] - a[i]) + v[4] * (d[i] - a[i]);
                            assert!((at - v[i]).abs() < 1e-4);
                        }
                    }
                    area += (tile[1][3] - tile[0][3]) * (tile[3][4] - tile[0][4]);
                }
                assert!((area - 1.).abs() < 1e-4);
            }
            // Every vertex names its own cell.
            for (n, v) in floor.vertices.iter().enumerate() {
                let cell = bits(v) / 8;
                assert_eq!((cell % 64, cell / 64), (n / 20 % columns, n / 20 / columns));
                assert!((low[0] + (cell % 64) as f32 - v[0]).abs() <= 1.);
                assert!((low[2] + (cell / 64) as f32 - v[2]).abs() <= 1.);
            }
            let (floor, slab) = (floor.finish(), slab.finish());
            assert_eq!((floor.center, floor.size), (slab.center, slab.size));
            assert_eq!(high[1], 1.25);
        }
        assert!(
            geometry(r#"{"shape":"tiles","bounds":{"at":[0,0,0],"size":[33,0.5,2]}}"#).is_err()
        );
    }
    #[test]
    fn chrome_and_lights_have_separate_faces_and_matching_footprints() {
        let mut slab = Mesh::default();
        slab.block(BASE, false).unwrap();
        let mut support = Mesh::default();
        support.support(BASE, 0.).unwrap();
        assert_eq!(support.vertices.len(), 16);
        assert!(support.vertices.iter().all(|v| v[5] >= 0.5));
        assert!(slab.vertices.iter().all(|v| v[5] < 0.5));
        let base = slab.finish();
        let lights = support.finish();
        for axis in [0, 2] {
            assert_eq!(base.size[axis], lights.size[axis]);
            assert_eq!(
                base.center[axis] - base.size[axis] / 2.,
                lights.center[axis]
            );
        }
        assert_eq!(
            base.center[1] - base.size[1] / 2.,
            lights.center[1] + lights.size[1]
        );
        assert!(
            geometry(r#"{"shape":"support","bounds":{"at":[0,0,0],"size":[3,0.5,2]},"below":0}"#)
                .is_err()
        );
    }
    #[test]
    fn all_routes_remain_orthogonal() {
        for n in -8..=8 {
            let mut to = START;
            to.on.at = [6.4, 0.25 * n as f32, -4.];
            to.edge = Edge::Left;
            let path = route(START, to, &[[2.45, 0.01, 4.], [5., 0., 4.]]).unwrap();
            assert_eq!(path[0], START.locate().unwrap().0);
            assert_eq!(path.last(), Some(&to.locate().unwrap().0));
            for pair in path.windows(2) {
                assert_eq!((0..3).filter(|&i| pair[0].0[i] != pair[1].0[i]).count(), 1);
            }
        }
    }
    #[test]
    fn port_is_a_single_face_centered_on_the_socket() {
        for edge in [Edge::Front, Edge::Right, Edge::Back, Edge::Left] {
            let socket = Socket { edge, ..START };
            let mut mesh = Mesh::default();
            mesh.port(socket).unwrap();
            assert_eq!(mesh.vertices.len(), 4);
            let port = mesh.finish();
            assert_eq!(port.center(), socket.locate().unwrap().0.world());
            let (dx, dz) = edge.tangent();
            assert_eq!(port.size(), [dx.abs() * 1.5, 1.5, dz.abs() * 1.5]);
        }
    }

    #[test]
    fn terminal_legs_lie_flush_with_the_socket_faces() {
        for edge in [Edge::Front, Edge::Right, Edge::Back, Edge::Left] {
            let from = Socket { edge, ..START };
            let mut to = from;
            to.on.at = [9., 2., 7.];
            let path = route(from, to, &[]).unwrap();
            let mut mesh = Mesh::default();
            mesh.connection(&path, edge, edge);
            let quads = mesh.vertices.as_chunks::<4>().0;
            let axis = match edge {
                Edge::Front | Edge::Back => 2,
                Edge::Left | Edge::Right => 0,
            };
            for (socket, quad) in [(from, &quads[0]), (to, quads.last().unwrap())] {
                let plane = socket.locate().unwrap().0.world()[axis];
                assert!(quad.iter().all(|v| v[axis] == plane));
            }
        }
    }

    #[test]
    fn free_drops_face_the_camera_around_their_snapped_axis() {
        let path = [
            [-4., 1.5, 0.],
            [-4., 1.25, 0.],
            [-4., 0., 0.],
            [1., 0., 0.],
            [1., 0.75, 0.],
            [1., 1., 0.],
        ]
        .map(|p| Point::snap(p).unwrap());
        let mut mesh = Mesh::default();
        mesh.connection(&path, Edge::Right, Edge::Left);
        for (i, quad) in mesh.vertices.as_chunks::<4>().0.iter().enumerate() {
            for &[x, _, z, _, v, _] in quad {
                if i == 1 || i == 3 {
                    let offset = 0.5 - v;
                    assert!(offset.abs() > 0. && offset.abs() < 0.5);
                    let axis = path[i].world();
                    assert!((x - offset - axis[0]).abs() < 1e-6);
                    assert!((z + offset - axis[2]).abs() < 1e-6);
                } else {
                    assert!(v == 0. || v == 1.);
                }
            }
        }
    }

    #[test]
    fn shortest_vertical_trace_preserves_its_uv_bit() {
        for dy in [-1, 1] {
            let mut mesh = Mesh::default();
            mesh.connection(
                &[Point([0, 0, 0]), Point([0, dy, 0])],
                Edge::Front,
                Edge::Front,
            );
            for (v, high) in mesh.vertices.iter().zip([false, true, true, false]) {
                assert!((0.0..=1.0).contains(&v[3]));
                assert_eq!(v[3] >= 0.5, high);
            }
        }
    }

    #[test]
    fn light_travels_continuously_around_bends_and_drops() {
        let path = [
            [0., 0., 0.],
            [2., 0., 0.],
            [2., 0., 1.],
            [2., 0.25, 1.],
            [0., 0.25, 1.],
            [0., 0.25, 0.],
            [0., 0., 0.],
        ]
        .map(|p| Point::snap(p).unwrap());
        let mut mesh = Mesh::default();
        mesh.connection(&path, Edge::Front, Edge::Left);
        let mut distance = 0.;
        for (pair, quad) in path.windows(2).zip(mesh.vertices.as_chunks::<4>().0) {
            let axis = (0..3).find(|&i| pair[0].0[i] != pair[1].0[i]).unwrap();
            let progress = |v: &[f32; 6]| (v[3] - if v[3] > 0.5 { 0.5 } else { 0. } - 0.2) * 10.;
            let at = |p: Point| {
                let u = (p.world()[axis] - quad[0][axis]) / (quad[1][axis] - quad[0][axis]);
                progress(&quad[0]) * (1. - u) + progress(&quad[1]) * u
            };
            assert!((at(pair[0]) - distance / 6.5).abs() < 1e-6);
            distance += (pair[0].world()[axis] - pair[1].world()[axis]).abs();
            assert!((at(pair[1]) - distance / 6.5).abs() < 1e-6);
        }
        assert_eq!(distance, 6.5);
    }
    #[test]
    fn rejects_invalid_and_oversize_inputs() {
        assert!(
            Socket {
                offset: 9.,
                ..START
            }
            .locate()
            .is_err()
        );
        assert!(Point::snap([f32::NAN, 0., 0.]).is_err());
        assert!(route(START, START, &[[0.; 3]; 257]).is_err());
        assert!(geometry(r#"{"shape":"block","bounds":{"at":[0,0,0],"size":[3,2,0]}}"#).is_err());
    }
    #[test]
    fn ippm_uses_snapped_vertices() {
        let mut mesh = Mesh::default();
        mesh.block(BASE, false).unwrap();
        let g = mesh.finish();
        assert_eq!(g.center, [0., 1.5, 0.]);
        assert_eq!(g.size, [8., 1., 4.]);
        assert_eq!(&g.bytes[0..4], b"IPPM");
        assert_eq!(g.bytes.len(), 16 + 24 * 24 + 36 * 2);
        for vertex in g.bytes[16..16 + 24 * 24].as_chunks::<24>().0 {
            for (i, origin) in g.center.into_iter().enumerate() {
                let pos = origin + f32::from_le_bytes(vertex[i * 4..i * 4 + 4].try_into().unwrap());
                let step = if i == 1 { 0.25 } else { 1. };
                assert_eq!(pos % step, 0.);
            }
        }
    }
}
