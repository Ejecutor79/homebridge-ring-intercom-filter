# Changelog

## 1.0.0 - 2026-12-12

First public release, after two weeks of tests with real calls on one installation.

- Video doorbell *Citofono* with ding notification, snapshot, live video (WebRTC), two-way audio and battery level.
- Filter for calls without video (calls for other apartments): switch *Filtro chiamate vicini* (off by default) and motion sensor *Chiamata altri appartamenti*.
- Separate lock accessory *Portone* that opens the door through Ring.
- Switches *Correzione immagine* (ffmpeg `eq`, live view re-encoded to H.264 Baseline) and *Filtro audio* (50 Hz mains hum filter).
- Switch *Registrazione chiamate*: records calls with video and live views, with date and time on the picture; camera *Ultime chiamate* plays the last recordings in a loop and is shown only while recording is on.
- Ring login from the Homebridge UI (custom settings page with 2-step verification) or with the `ring-intercom-login` command.
- Fix for Ring push notifications that could not be decrypted (dgreif/ring#1877): `@eneris/push-receiver` 4.4.0 through a Node resolve hook.
