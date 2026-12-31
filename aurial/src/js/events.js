import {ArrayDeleteElement} from './util'

/**
* A stupidly simple publish-subscribe event bus implementation.
*/
export default class Events {
	subscribers = {};

	subscribe(sub) {
		if (!(sub.event instanceof Array)) sub.event = [sub.event];

		for (var i = 0; i < sub.event.length; i++) {
			if (!this.subscribers[sub.event[i]]) {
				this.subscribers[sub.event[i]] = [];
			}

			if (this.subscribers[sub.event[i]].indexOf(sub.subscriber) <= -1) {
				this.subscribers[sub.event[i]].push(sub.subscriber);
			}
		}
	}

	unsubscribe(sub) {
		if (!(sub.event instanceof Array)) sub.event = [sub.event];

		for (var i = 0; i < sub.event.length; i++) {
			if (this.subscribers[sub.event[i]]) {
				ArrayDeleteElement(this.subscribers[sub.event[i]], sub.subscriber);
			}
		}
	}

	publish(event) {
		if (this.subscribers[event.event]) {
			// 先复制订阅者数组：回调内退订不会改变正在遍历的列表、跳过后续订阅者
			var subscribers = this.subscribers[event.event].slice();
			for (var i = 0; i < subscribers.length; i++) {
				subscribers[i].receive(event);
			}
		}
	}
}
