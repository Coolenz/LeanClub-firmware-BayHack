/** Shoulder-relative IK for an offline rep, in metres. X is the wearer's left,
 * -Y is forward, Z is up. A single IMU gives no anatomical origin or heading:
 * fit ONE translation and yaw for the whole rep. No phase, clock, nominal
 * curve or endpoint constraints enter the anchor fit. The pose is illustrative.
 * A fixed shoulder cannot distinguish trunk motion from movement of the arm.
 */
const upper = .30, fore = .26, ringDistance = .20;
const add = (a, b) => [a[0]+b[0], a[1]+b[1], a[2]+b[2]];
const sub = (a, b) => [a[0]-b[0], a[1]-b[1], a[2]-b[2]];
const mul = (a, s) => [a[0]*s, a[1]*s, a[2]*s];
const dot = (a, b) => a[0]*b[0]+a[1]*b[1]+a[2]*b[2];
const norm = a => Math.hypot(...a);
const unit = (a, fallback) => norm(a)>1e-10 ? mul(a, 1/norm(a)) : fallback;
const clamp = (x, lo, hi) => Math.max(lo, Math.min(hi, x));

// Priors specify a starting region, heading of the outward effort and elbow
// bend plane, not the amount or time course of motion. For the band, infer
// where the unseen grip might be by letting the forearm reach upward.
function placement(exercise, s, band) {
  if (band) return {origin:[.145*s,-.09,-.095], heading:[.45*s,1]};
  switch (exercise) {
    case '卧推':
    case '器械推胸':
      return {origin:[.11*s,-.24,-.105], heading:[-.2*s,-1], pole:[s,.65,-.8]};
    case '俯身划船':
      return {origin:[.075*s,-.215,-.445], heading:[.1*s,1], pole:[.45*s,1,.1]};
    case '哑铃推肩':
      return {origin:[.23*s,-.135,.035], heading:[-s,.1], pole:[s,.2,-1]};
    case '哑铃侧平举':
      return {origin:[.403*s,-.075,-.353], heading:[s,-.1], pole:[.3*s,1,-.32], extended:true};
    default:
      return {origin:[.055*s,-.165,-.445], heading:[.05*s,-1], pole:[.2*s,.32,-1]};
  }
}

function heading(points, target) {
  // Use the chord of the strongest measured horizontal excursion. Nearby
  // samples in its hemisphere reduce sensitivity to a single extremum.
  let best = 0, dx = 0, dy = 0;
  for (const [x,y] of points) {
    const d = x*x+y*y;
    if (d > best) { best = d; dx = x; dy = y; }
  }
  if (best < .008**2) return 0;  // no meaningful horizontal heading
  let a = 0, b = 0;
  for (const [x,y] of points) {
    const w = Math.max(0, (x*dx+y*dy)/best-.6);
    a += w*x;
    b += w*y;
  }
  return Math.atan2(target[1]*a-target[0]*b, target[0]*a+target[1]*b);
}

function originFit(points, {origin:prior,extended}, band) {
  // Minimize distance from the arm's reachable volume (or band sphere).
  // A weak prior resolves the multiple possible shoulder locations.
  let offset = prior;
  // The lateral-raise avatar keeps the elbow almost straight (18–25°).
  // Pick a translation near that workspace, without scaling the IMU trace.
  const min = band ? ringDistance : (extended ? .54 : .18);
  const max = band ? ringDistance : .549;
  const weight = band || extended ? .018 : .05;
  for (let i=0; i<30; i++) {
    const shift = [0,0,0];
    for (const [x,y,z] of points) {
      const a=x+offset[0], b=y+offset[1], c=z+offset[2];
      const r = Math.hypot(a,b,c);
      if (r<1e-8 || (r<=max && r>=min)) continue;
      const step = (clamp(r,min,max)-r)/r;
      shift[0] += step*a; shift[1] += step*b; shift[2] += step*c;
    }
    const delta = add(mul(shift, 1/points.length), mul(sub(prior,offset), weight));
    offset = add(offset, delta);
    if (norm(delta)<1e-6) break;
  }
  if (!band && !extended) {
    // Prefer a single reachable translation over clipping isolated samples.
    // Solve the worst constraint first. If outliers make all placements
    // impossible, the IK still reports the residual separately.
    for (let i=0; i<16; i++) {
      let correction, worst=0;
      for (const p of points) {
        const a=add(p,offset), r=norm(a);
        const error=clamp(r,.158,.555)-r;
        if (Math.abs(error)>worst) {
          worst=Math.abs(error);
          correction=mul(unit(a,unit(prior)),error);
        }
      }
      if (worst<1e-6) break;
      offset = add(offset,mul(correction,.8));
    }
  }
  return offset;
}

function transverse(v, axis) {
  return sub(v, mul(axis, dot(axis,v)));
}

function wristIK(anchor, pole, previous) {
  const d = clamp(norm(anchor), upper-fore, upper+fore);
  const axis = unit(anchor, previous?.axis || [0,0,-1]);
  const hand = mul(axis,d);
  // The elbow lies on the intersection circle of the two bone spheres.
  const along = (d*d+upper*upper-fore*fore)/(2*d);
  const radius = Math.sqrt(Math.max(0,upper*upper-along*along));
  const raw = transverse(pole,axis);
  const fallback = transverse(Math.abs(axis[0])<.9 ? [1,0,0] : [0,1,0],axis);
  const last = previous && unit(transverse(previous.bend,axis));
  let bend = unit(raw, last || unit(fallback));
  if (last) {
    // Keep the bend plane continuous when target and pole become collinear.
    const weight = clamp(norm(raw)*1.5, 0, 1);
    if (dot(last,bend)<0) bend=mul(bend,-1);
    bend = unit(add(mul(bend,weight),mul(last,1-weight)),last);
  }
  const elbow = add(mul(axis,along),mul(bend,radius));
  return {axis,bend,elbow,hand,gap:norm(sub(anchor,hand))};
}

function bandIK(anchor, side, previous) {
  const axis = unit(anchor,previous?.axis || [side,0,0]);
  const elbow = mul(axis,upper);
  const grip = [.16*side,-.12,.42];
  const hand = add(elbow,mul(unit(sub(grip,elbow)),fore));
  return {axis,elbow,hand,gap:Math.abs(norm(anchor)-ringDistance)};
}

/** yaw is in radians. scale is always 1. gap measures the residual at the
 * wrist joint or at the estimated upper-arm strap (20 cm below the shoulder).
 */
export function fitRep(rep,exercise,wrist) {
  const rows = rep?.xyz;
  if (!rows?.length) return {samples:[],scale:1,yaw:0};
  if (!Array.isArray(rows) || rows.some(row => !Array.isArray(row) || row.length!==4 || !row.every(Number.isFinite))) {
    throw new TypeError('轨迹需要有效的时间和三轴坐标');
  }
  const side = wrist?.startsWith('右') ? -1 : 1;
  const band = wrist?.includes('大臂') || (!wrist && exercise==='引体向上');
  const model = placement(exercise,side,band);
  const start = rows[0].slice(1);
  const relative = rows.map(row => sub(row.slice(1),start));
  const preferred = heading(relative, model.heading);
  let yaw, points, origin, best=Infinity;
  // Elevations with little horizontal travel can make the heading ambiguous.
  // Test nearby headings for a less folded elbow, using the same rigid
  // transform at every instant. The target positions remain untouched.
  const offsets = model.extended ? [0,.7,-.7,1.25,-1.25,1.55,-1.55] : [0];
  for (const angle of offsets) {
    const theta=preferred+angle, c=Math.cos(theta), s=Math.sin(theta);
    const rotated = relative.map(([x,y,z]) => [c*x-s*y,s*x+c*y,z]);
    const offset = originFit(rotated, model, band);
    let cost = .0002*angle**2;
    if (offsets.length>1) {
      for (const p of rotated) cost += (norm(add(p,offset))-.54)**2/rotated.length;
    }
    if (cost<best) {
      best = cost;
      yaw = Math.atan2(s,c);
      points = rotated;
      origin = offset;
    }
  }
  let pose;
  const samples = points.map(p => {
    const anchor = add(origin,p);
    pose = band ? bandIK(anchor,side,pose) : wristIK(anchor,model.pole,pose);
    const {elbow,hand,gap} = pose;
    return {anchor,elbow,hand,gap};
  });
  return {samples, scale:1, yaw};
}
