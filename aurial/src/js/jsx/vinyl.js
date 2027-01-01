import {h} from 'preact';

/*
 * VinylCover (2.0.0): pure display component, the default cover for a track that
 * has no cover art.
 *
 * 2.0.0 switched from hand-drawn SVG figures to ONE community vinyl image:
 *   freesvg.org #77328 "LP vinyl record" (Public Domain CC0, "Simple record with
 *   red label"). It ships as src/css/vinyl-record.svg, is copied to
 *   build/htdocs/css/vinyl-record.svg by webpack, and is painted by default.css
 *   (.ui6-vinyl-fig background). Provenance + sha256 live in
 *   aurial/LICENSES-ICONS.md.
 *
 * Animation is NetEase's record spin: the disc rotates 20s per revolution
 * (linear, infinite) while playing: data-spin="1". On pause/stop the CSS freezes
 * it in place (animation-play-state: paused). No tonearm, no progress-driven
 * parts: the old arm/mark layers were removed in 2.0.0.
 *
 * Layout: the now-playing card puts the badge row ABOVE the record
 * (.ui6-np-cover[data-cover="0"] is a column flex in default.css), the record
 * below. The playbar cover (44px) uses the same figure without the badge row.
 *
 * props:
 *   size  square side in px -> CSS custom property --ui6-vinyl-size
 *         (220 in nowplaying.js, 44 in the bottom playbar).
 *   spin  truthy while MPD state is play (stateCode == 2); falsy => data-spin="0"
 *         and the CSS pauses the spin without resetting the angle.
 *   progress 0..100 (kept for compatibility, exported as data-progress; no visual
 *         part depends on it any more).
 */

export function VinylCover(props) {
	var size = Number(props.size) > 0 ? Number(props.size) : 220;
	var spin = props.spin ? 1 : 0;
	var raw = Number(props.progress);
	var progress = isFinite(raw) ? Math.min(100, Math.max(0, raw)) : 0;
	return (
		<div className="ui6-vinyl" data-spin={spin} data-size={size}
			data-progress={Math.round(progress)} aria-hidden="true"
			style={{'--ui6-vinyl-size': size + 'px'}}>
			<div className="ui6-vinyl-fig"></div>
		</div>
	);
}

export default VinylCover;
