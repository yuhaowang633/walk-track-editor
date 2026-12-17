/*!
 * walkgen.js — realistic walking GPX generator (browser + CommonJS, no dependencies)
 *
 * Model (matches the companion Python generator):
 *   - mean-reverting walking speed (Ornstein-Uhlenbeck process)
 *   - lateral walking wander (OU process)
 *   - correlated (AR(1)) + white Gaussian GPS position noise
 *   - optional stop time at waypoints
 *   - smooth elevation drift, course / accuracy / speed extensions
 *
 * Public API:
 *   WalkGen.simulate({ path, stops, ... }) -> { points, meta }
 *   WalkGen.buildGpx(points, meta, { name, extensions }) -> string
 *   WalkGen.generate({ path, stops, ... }) -> { points, meta, gpx }
 *   WalkGen.stopsAlongPath(path, waypoints) -> [{ s, stop_s }]
 *   WalkGen.cadenceHz(speed) -> Hz
 */
(function (root, factory) {
  if (typeof module === 'object' && module.exports) module.exports = factory();
  else root.WalkGen = factory();
})(typeof self !== 'undefined' ? self : this, function () {
  'use strict';

  var METERS_PER_DEG_LAT = 111320.0;

  var DEFAULTS = {
    speed: 1.35,
    speedVar: 0.16,
    minSpeed: 0.45,
    maxSpeed: 2.2,
    lateralWander: 0.35,
    noise: 1.5,
    corrTime: 20.0,
    fixRate: 1.0,
    elevation: 50.0,
    elevVar: 3.0,
    name: 'campus-walk',
    extensions: true,
    seed: null,
    startTime: null
  };

  function clamp(v, lo, hi) {
    return v < lo ? lo : v > hi ? hi : v;
  }

  /* Step frequency for walking: ~1.87 Hz at 1.35 m/s (stride ~0.72 m). */
  function cadenceHz(speedMps) {
    if (speedMps < 0.15) return 0.0;
    return clamp(1.55 + 0.65 * (speedMps - 0.9), 1.4, 2.4);
  }

  /* Deterministic 32-bit PRNG (mulberry32). */
  function makeRng(seed) {
    var a = seed >>> 0;
    var spare = null;
    function next() {
      a = (a + 0x6D2B79F5) >>> 0;
      var t = Math.imul(a ^ (a >>> 15), 1 | a);
      t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
      return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
    }
    function gauss() {
      if (spare !== null) {
        var s = spare;
        spare = null;
        return s;
      }
      var u1 = 0;
      var u2 = 0;
      // Avoid log(0).
      while (u1 === 0) u1 = next();
      u2 = next();
      var mag = Math.sqrt(-2.0 * Math.log(u1));
      spare = mag * Math.sin(2.0 * Math.PI * u2);
      return mag * Math.cos(2.0 * Math.PI * u2);
    }
    function uniform(lo, hi) {
      return lo + (hi - lo) * next();
    }
    return { next: next, gauss: gauss, uniform: uniform };
  }

  function fmtTime(ms) {
    return new Date(ms).toISOString();
  }

  function xmlEscape(s) {
    return String(s)
      .replace(/&/g, '&amp;')
      .replace(/</g, '&lt;')
      .replace(/>/g, '&gt;')
      .replace(/"/g, '&quot;')
      .replace(/'/g, '&apos;');
  }

  /* Polyline in a local east/north projection around the first waypoint. */
  function LocalPath(waypoints) {
    this.lat0 = waypoints[0].lat;
    this.lon0 = waypoints[0].lon;
    var cos0 = Math.cos(this.lat0 * Math.PI / 180);
    this.xy = waypoints.map(function (w) {
      return [
        (w.lon - this.lon0) * METERS_PER_DEG_LAT * cos0,
        (w.lat - this.lat0) * METERS_PER_DEG_LAT
      ];
    }, this);
    this.cum = [0.0];
    for (var i = 1; i < this.xy.length; i++) {
      var dx = this.xy[i][0] - this.xy[i - 1][0];
      var dy = this.xy[i][1] - this.xy[i - 1][1];
      this.cum.push(this.cum[this.cum.length - 1] + Math.hypot(dx, dy));
    }
    this.length = this.cum[this.cum.length - 1];
    this._cos0 = cos0;
  }

  LocalPath.prototype.toLatLon = function (x, y) {
    return [
      this.lat0 + y / METERS_PER_DEG_LAT,
      this.lon0 + x / (METERS_PER_DEG_LAT * this._cos0)
    ];
  };

  LocalPath.prototype.sample = function (s) {
    s = clamp(s, 0.0, this.length);
    // Upper-bound binary search: largest idx with cum[idx] <= s.
    var lo = 0, hi = this.cum.length - 1;
    while (lo < hi) {
      var mid = (lo + hi + 1) >> 1;
      if (this.cum[mid] <= s) lo = mid; else hi = mid - 1;
    }
    var idx = Math.min(lo, this.xy.length - 2);
    var x0 = this.xy[idx][0], y0 = this.xy[idx][1];
    var x1 = this.xy[idx + 1][0], y1 = this.xy[idx + 1][1];
    var segLen = this.cum[idx + 1] - this.cum[idx];
    var t = segLen <= 1e-9 ? 0.0 : (s - this.cum[idx]) / segLen;
    return {
      x: x0 + (x1 - x0) * t,
      y: y0 + (y1 - y0) * t,
      heading: Math.atan2(x1 - x0, y1 - y0)
    };
  };

  function normalizePoint(p) {
    if (Array.isArray(p)) {
      return { lon: Number(p[0]), lat: Number(p[1]), stop_s: p.length >= 3 ? Number(p[2]) || 0 : 0 };
    }
    if (p && typeof p === 'object') {
      var lon = p.lon !== undefined ? p.lon : p.lng;
      return {
        lon: Number(lon),
        lat: Number(p.lat),
        stop_s: Number(p.stop_s !== undefined ? p.stop_s : (p.stop || 0)) || 0
      };
    }
    throw new Error('invalid path point');
  }

  function normalizePath(path) {
    if (!Array.isArray(path) || path.length < 2) throw new Error('route needs at least two points');
    return path.map(function (p, idx) {
      var q = normalizePoint(p);
      if (!isFinite(q.lon) || !isFinite(q.lat) || q.lat < -90 || q.lat > 90 || q.lon < -180 || q.lon > 180) {
        throw new Error('coordinate out of range at index ' + idx);
      }
      return q;
    });
  }

  /*
   * Project waypoints that have stop_s > 0 onto the path polyline and return
   * their cumulative distance along the path, sorted ascending.
   */
  function stopsAlongPath(path, waypoints) {
    var pts = normalizePath(path);
    if (!waypoints || !waypoints.length) return [];
    var lp = new LocalPath(pts);
    var stops = [];
    waypoints.forEach(function (w) {
      var q = normalizePoint(w);
      if (!(q.stop_s > 0)) return;
      var cos0 = Math.cos(lp.lat0 * Math.PI / 180);
      var wx = (q.lon - lp.lon0) * METERS_PER_DEG_LAT * cos0;
      var wy = (q.lat - lp.lat0) * METERS_PER_DEG_LAT;
      var bestD2 = Infinity;
      var bestS = 0;
      for (var i = 0; i < lp.xy.length - 1; i++) {
        var ax = lp.xy[i][0], ay = lp.xy[i][1];
        var bx = lp.xy[i + 1][0], by = lp.xy[i + 1][1];
        var dx = bx - ax, dy = by - ay;
        var len2 = dx * dx + dy * dy;
        var t = len2 <= 1e-12 ? 0 : ((wx - ax) * dx + (wy - ay) * dy) / len2;
        t = clamp(t, 0, 1);
        var px = ax + dx * t, py = ay + dy * t;
        var d2 = (wx - px) * (wx - px) + (wy - py) * (wy - py);
        if (d2 < bestD2) {
          bestD2 = d2;
          bestS = lp.cum[i] + (lp.cum[i + 1] - lp.cum[i]) * t;
        }
      }
      stops.push({ s: bestS, stop_s: q.stop_s });
    });
    stops.sort(function (a, b) { return a.s - b.s; });
    return stops;
  }

  function simulate(options) {
    if (!options || !options.path) throw new Error('options.path is required');
    var opts = {};
    Object.keys(DEFAULTS).forEach(function (k) { opts[k] = DEFAULTS[k]; });
    Object.keys(options).forEach(function (k) {
      if (options[k] !== undefined && options[k] !== null) opts[k] = options[k];
    });

    var waypoints = normalizePath(options.path);
    var path = new LocalPath(waypoints);
    if (path.length <= 0.1) throw new Error('route length is ~0 m');
    if (opts.fixRate < 0.1 || opts.fixRate > 10) throw new Error('fixRate must be 0.1–10 Hz');

    var seed = opts.seed === null || opts.seed === undefined
      ? Math.floor(Math.random() * 0x7fffffff)
      : (Number(opts.seed) >>> 0);
    var rng = makeRng(seed);

    var dt = 1.0 / opts.fixRate;
    var baseSpeed = opts.speed;
    var theta = 0.25;
    var sigmaV = opts.speedVar;
    var v = baseSpeed;

    var tauLat = 6.0;
    var sigmaLat = opts.lateralWander;

    var tauGps = opts.corrTime;
    var phi = Math.exp(-dt / tauGps);
    var sigmaAr = opts.noise * 0.75;
    var sigmaWhite = opts.noise * 0.22;
    var arE = 0.0, arN = 0.0, latOff = 0.0;

    var elevPhases = [rng.uniform(0, Math.PI * 2), rng.uniform(0, Math.PI * 2), rng.uniform(0, Math.PI * 2)];
    var elevFreqs = [rng.uniform(0.008, 0.02), rng.uniform(0.02, 0.05), rng.uniform(0.05, 0.09)];

    var pendingStops;
    if (Array.isArray(options.stops)) {
      pendingStops = options.stops
        .filter(function (s) { return s && s.stop_s > 0; })
        .map(function (s) { return [Number(s.s) || 0, Number(s.stop_s)]; })
        .sort(function (a, b) { return a[0] - b[0]; });
    } else {
      pendingStops = [];
      var cum = 0;
      for (var wi = 0; wi < waypoints.length; wi++) {
        if (wi > 0) {
          var dLat = (waypoints[wi].lat - waypoints[wi - 1].lat) * METERS_PER_DEG_LAT;
          var dLon = (waypoints[wi].lon - waypoints[wi - 1].lon) * METERS_PER_DEG_LAT *
            Math.cos(waypoints[wi].lat * Math.PI / 180);
          cum += Math.hypot(dLat, dLon);
        }
        if (waypoints[wi].stop_s > 0) pendingStops.push([cum, waypoints[wi].stop_s]);
      }
      pendingStops.sort(function (a, b) { return a[0] - b[0]; });
    }

    var startMs;
    if (opts.startTime instanceof Date) startMs = opts.startTime.getTime();
    else if (typeof opts.startTime === 'string' && opts.startTime) startMs = new Date(opts.startTime).getTime();
    else startMs = Date.now();
    if (!isFinite(startMs)) throw new Error('invalid startTime');
    startMs = Math.floor(startMs / 1000) * 1000;

    var stopRemaining = 0.0;
    if (pendingStops.length && pendingStops[0][0] <= 1e-9) {
      stopRemaining = pendingStops.shift()[1];
    }

    var t = 0.0;
    var s = 0.0;
    var steps = 0.0;
    var movingTime = 0.0;
    var points = [];

    function emit(sVal, tVal, speedTrue) {
      var pos = path.sample(sVal);

      latOff += (-latOff / tauLat) * dt + sigmaLat * Math.sqrt(2.0 * dt / tauLat) * rng.gauss();
      var px = pos.x + Math.cos(pos.heading) * latOff;
      var py = pos.y - Math.sin(pos.heading) * latOff;

      var arScale = Math.sqrt(Math.max(0.0, 1.0 - phi * phi));
      arE = phi * arE + arScale * sigmaAr * rng.gauss();
      arN = phi * arN + arScale * sigmaAr * rng.gauss();
      var gx = px + arE + sigmaWhite * rng.gauss();
      var gy = py + arN + sigmaWhite * rng.gauss();
      var ll = path.toLatLon(gx, gy);

      var elev = opts.elevation + opts.elevVar * (
        0.5 * Math.sin(elevFreqs[0] * sVal + elevPhases[0]) +
        0.3 * Math.sin(elevFreqs[1] * sVal + elevPhases[1]) +
        0.2 * Math.sin(elevFreqs[2] * sVal + elevPhases[2])
      ) + 0.15 * rng.gauss();

      var course = ((pos.heading * 180 / Math.PI) + rng.gauss() * 1.5) % 360;
      if (course < 0) course += 360;
      var accuracy = Math.max(1.5, opts.noise * 1.5 + Math.abs(rng.gauss() * 0.6));
      points.push({
        lat: ll[0],
        lon: ll[1],
        ele: elev,
        timeMs: startMs + Math.round(tVal * 1000),
        speed: Math.max(0.0, speedTrue + rng.gauss() * 0.04),
        course: course,
        accuracy: accuracy,
        s: sVal
      });
    }

    var maxIters = Math.floor((path.length / 0.2 + 3600 * 4) * opts.fixRate) + 1000;
    var iters = 0;
    var vTrue;
    while (true) {
      iters++;
      if (iters > maxIters) throw new Error('simulation exceeded iteration guard');

      if (stopRemaining > 0.0) {
        vTrue = 0.0;
        stopRemaining -= dt;
        v = baseSpeed;
      } else {
        v += theta * (baseSpeed - v) * dt + sigmaV * Math.sqrt(dt) * rng.gauss();
        v = clamp(v, opts.minSpeed, opts.maxSpeed);
        vTrue = v;
        if (vTrue > 0.1) {
          steps += cadenceHz(vTrue) * dt;
          movingTime += dt;
        }
      }

      emit(s, t, vTrue);

      if (s >= path.length - 1e-6) break;

      if (vTrue <= 1e-6) {
        t += dt;
        continue;
      }

      var remaining = path.length - s;
      var stepDist = vTrue * dt;
      // Always advance the clock by the full fix interval so the GPS noise
      // state stays consistent with the time delta (no compressed last step).
      s = stepDist >= remaining ? path.length : s + stepDist;
      t += dt;

      while (pendingStops.length && s >= pendingStops[0][0] - 1e-6) {
        stopRemaining += pendingStops.shift()[1];
      }
    }

    var duration = t;
    var movingSpeed = movingTime > 0 ? path.length / movingTime : 0.0;
    var avgSpeed = duration > 0 ? path.length / duration : 0.0;
    var meta = {
      distance_m: Math.round(path.length * 100) / 100,
      points: points.length,
      duration_s: Math.round(duration * 100) / 100,
      fix_rate_hz: opts.fixRate,
      avg_speed_mps: Math.round(avgSpeed * 1000) / 1000,
      moving_avg_speed_mps: Math.round(movingSpeed * 1000) / 1000,
      steps: Math.round(steps),
      cadence_hz: movingTime > 0 ? Math.round((steps / movingTime) * 1000) / 1000 : 0.0,
      noise_sigma_m: opts.noise,
      speed_base_mps: baseSpeed,
      speed_sigma_mps: sigmaV,
      seed: seed,
      start_lat: waypoints[0].lat,
      start_lon: waypoints[0].lon,
      end_lat: waypoints[waypoints.length - 1].lat,
      end_lon: waypoints[waypoints.length - 1].lon,
      start_time: fmtTime(points[0].timeMs),
      end_time: fmtTime(points[0].timeMs + Math.round(duration * 1000))
    };
    return { points: points, meta: meta };
  }

  function buildGpx(points, meta, options) {
    var opts = options || {};
    var name = xmlEscape(opts.name || 'campus-walk');
    var withExt = opts.extensions !== false;
    var lines = [
      '<?xml version="1.0" encoding="UTF-8"?>',
      '<gpx version="1.1" creator="walk-track-editor"',
      '     xmlns="http://www.topografix.com/GPX/1/1"',
      '     xmlns:hunter="urn:hunter-lbs:gpx:1">',
      '  <metadata>',
      '    <name>' + name + '</name>',
      '    <time>' + fmtTime(points[0].timeMs) + '</time>',
      '  </metadata>',
      '  <trk>',
      '    <name>' + name + '</name>',
      '    <type>walking</type>',
      '    <trkseg>'
    ];
    for (var i = 0; i < points.length; i++) {
      var p = points[i];
      lines.push('      <trkpt lat="' + p.lat.toFixed(7) + '" lon="' + p.lon.toFixed(7) + '">');
      lines.push('        <ele>' + p.ele.toFixed(2) + '</ele>');
      lines.push('        <time>' + fmtTime(p.timeMs) + '</time>');
      if (withExt) {
        lines.push('        <extensions>');
        lines.push('          <hunter:speed>' + p.speed.toFixed(2) + '</hunter:speed>');
        lines.push('          <hunter:course>' + p.course.toFixed(1) + '</hunter:course>');
        lines.push('          <hunter:accuracy>' + p.accuracy.toFixed(1) + '</hunter:accuracy>');
        lines.push('        </extensions>');
      }
      lines.push('      </trkpt>');
    }
    lines.push('    </trkseg>');
    lines.push('  </trk>');
    lines.push('</gpx>');
    lines.push('');
    return lines.join('\n');
  }

  function generate(options) {
    var result = simulate(options);
    var gpx = buildGpx(result.points, result.meta, {
      name: options.name || DEFAULTS.name,
      extensions: options.extensions !== false
    });
    return { points: result.points, meta: result.meta, gpx: gpx };
  }

  return {
    DEFAULTS: DEFAULTS,
    cadenceHz: cadenceHz,
    makeRng: makeRng,
    stopsAlongPath: stopsAlongPath,
    simulate: simulate,
    buildGpx: buildGpx,
    generate: generate
  };
});
