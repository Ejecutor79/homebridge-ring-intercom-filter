# Changelog

## 1.0.6 - 2027-01-01

- Removed the diagnostic option `logFfmpeg`. It set `FFREPORT` for the whole Homebridge process, so the ffmpeg of other plugins on the same bridge wrote its reports into the folder of this plugin too.

## 1.0.5 - 2026-12-31

- Updated ring-client-api to 15.0.1 and werift to 0.29.3: they no longer use the `ip` package, so `npm audit` reports no vulnerabilities.
- Removed the module resolve hook for `@eneris/push-receiver`: ring-client-api 15 already uses the fixed version 4.4.0.
- Light live view (new option `videoLeggero`, on by default): the video is always re-encoded to at most 640x360, 15 fps and 150 kbit/s. With *Correzione immagine* off the original Ring stream (about 1500 kbit/s) was sent, so on mobile networks it was jerky, late or never arrived. Recordings keep the original quality.
- Faster doorbell with the filter on: when the video is clearly there (contrast above its threshold and bitrate at least 3 times its threshold) the doorbell rings without waiting for the end of the analysis. Calls without video are analysed for the full time, as before.
- If the Ring servers answer with an error at start, the plugin tries again every 60 seconds and keeps the login, instead of stopping.
- Node.js 22 needs version 22.19 or later (required by ring-client-api 15).

## 1.0.4 - 2026-12-31

- Door opening: the command is given up after 5 seconds. Without internet, ring-client-api tried it again every 5 seconds without end, so the door could open by itself when the connection came back. Now a command that got no answer is cancelled for good, also when the Ring login had to be renewed first.
- Home waits for the result and shows an error if the door was not opened (before, it always showed success).
- "Close" cancels an opening that is still waiting for Ring.
- The log says how long Ring took to accept the command.

## 1.0.3 - 2026-12-22

- The video modules (werift and the full ring-client-api) are loaded only after a successful login to Ring, no longer when Homebridge starts the plugin.
- Live view no longer stops after 120 seconds when *Registrazione chiamate* is on: the recorder now has its own ffmpeg process, and reaching its time limit does not close the Ring session.
- Calls are recorded for the configured length (`durataRegistrazione`). They stopped after about 5 seconds, when the video analysis ended.
- Live views opened with *Correzione immagine* off are recorded with video. The RTP packets shared with the recorder were modified for HomeKit, so the recording had audio only and was discarded.

## 1.0.2 - 2026-12-13

Same changes prepared for 1.0.1, which got stuck in npm's processing and never became installable.

- ffmpeg fallback: if the binary of ffmpeg-for-homebridge is missing (its download script is not run when npm blocks install scripts) or lacks libx264/libopus, the plugin uses the system ffmpeg (`/usr/local/bin`, `/opt/homebrew/bin`, `/usr/bin`) and says so in the log.
- Config schema: `required` moved to the object level (`"required": ["name"]`).
- Video decision: when both are measured, a call counts as "with video" only if contrast and bitrate are both above their thresholds. A call arriving while a live view was open gave bright frames with contrast 55 but 39 kbit/s and rang as a call with video.

## 1.0.0 - 2026-12-12

First public release, after two weeks of tests with real calls on one installation.

- Video doorbell *Citofono* with ding notification, snapshot, live video (WebRTC), two-way audio and battery level.
- Filter for calls without video (calls for other apartments): switch *Filtro chiamate vicini* (off by default) and motion sensor *Chiamata altri appartamenti*.
- Separate lock accessory *Portone* that opens the door through Ring.
- Switches *Correzione immagine* (ffmpeg `eq`, live view re-encoded to H.264 Baseline) and *Filtro audio* (50 Hz mains hum filter with 4 Hz wide notches, so the voice is not affected).
- Switch *Registrazione chiamate*: records calls with video and live views, with date and time on the picture; camera *Ultime chiamate* plays the last recordings in a loop and is shown only while recording is on.
- Ring login from the Homebridge UI (custom settings page with 2-step verification) or with the `ring-intercom-login` command.
- Fix for Ring push notifications that could not be decrypted (dgreif/ring#1877): `@eneris/push-receiver` 4.4.0 through a Node resolve hook, with a check at start in the log.
- Intercom re-subscribed to dings after the push token is registered, after every token change and every 6 hours (see dgreif/ring#1824).
- Optional critical alert (leak sensor *Chiamata citofono*) and doorbell repeat, following the video filter and stopping when the live view or the door is opened.
- Live view re-encoded at the resolution, frame rate and bitrate requested by Home, so it also works away from home through the home hub.
- Notification snapshot answered within about 4 s, using the frame of the current call when the analysis is still running.
- Test call: empty file `prova-chiamata` in the plugin folder.
