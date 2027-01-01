import { describeTimezones, type TimezoneRequest } from "./timezone-options";

self.onmessage = (event: MessageEvent<TimezoneRequest>) => self.postMessage(describeTimezones(event.data));
