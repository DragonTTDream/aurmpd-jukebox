/*
 * Shared WebSocket connection to the aurmpd backend.
 *
 * Commands are queued while the socket is still CONNECTING and flushed once it
 * opens, so code that runs early (a component constructor, for example) can no
 * longer throw "InvalidStateError: Sent before connected" — that exception used
 * to abort the first render and leave a completely blank page.
 *
 * Commands issued while the socket is CLOSED/CLOSING are dropped with a console
 * error instead of throwing, so a backend restart degrades visibly rather than
 * taking the UI down.
 */
const currentHostname = window.location.host;
const wsScheme = window.location.protocol === 'https:' ? 'wss://' : 'ws://';

export const socket = new WebSocket(wsScheme + currentHostname + '/ws');

const pending = [];

function dropPending(reason) {
	while (pending.length) {
		var cmd = pending.shift();
		console.error('WebSocket ' + reason + ', command dropped:', cmd);
	}
}

socket.addEventListener('open', function () {
	while (pending.length) {
		var cmd = pending.shift();
		try {
			socket.send(cmd);
		} catch (e) {
			console.error('WebSocket send failed:', cmd, e);
		}
	}
});

socket.addEventListener('error', function (event) {
	console.error('WebSocket connection error:', event);
	dropPending('connection error');
});

socket.addEventListener('close', function (event) {
	if (event && event.code) console.error('WebSocket closed:', event.code, event.reason || '');
	dropPending('connection closed');
});

export function sendCommand(cmd) {
	if (socket.readyState === WebSocket.OPEN) {
		socket.send(cmd);
	} else if (socket.readyState === WebSocket.CONNECTING) {
		pending.push(cmd);
	} else {
		console.error('WebSocket is not connected (state=' + socket.readyState + '), command dropped:', cmd);
	}
}
