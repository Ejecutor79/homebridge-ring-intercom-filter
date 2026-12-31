# homebridge-ring-intercom-filter

Homebridge plugin that brings a **Ring Intercom Video** into Apple Home as a **video doorbell**, with a **filter for calls meant for other apartments** of the building.

> **Not affiliated with Ring or Amazon.** It uses the unofficial Ring API through [ring-client-api](https://github.com/dgreif/ring).

## Why

On many analog building intercoms the Ring Intercom notifies **every** call on the line, also the ones for the neighbours. On the author's installation (Elvox 5601/800 video handset, Ring set to "FDX analog") the calls for other apartments always arrive **without video**: the building camera only turns on for the called apartment. [verified on one installation]

At every ding the plugin opens the live view for a few seconds (WebRTC, like the Ring app), measures the picture contrast with ffmpeg `signalstats` and the video bitrate, and decides whether there is a real picture or just black. Measured on 11 real calls: neighbour calls ~7 kbit/s with contrast 0, own calls 136–1379 kbit/s with contrast 73–120; all 11 classified correctly. [verified on one installation]

If your intercom behaves differently (video also on neighbour calls), the filter will not help, but the rest of the plugin still works.

## Accessories in Apple Home

| Accessory | Type | What it does |
|---|---|---|
| **Citofono** | Video doorbell | Ding notification with a snapshot, live video, two-way audio, battery level |
| **Portone** | Lock (separate accessory) | Opens the door (Ring "unlock"). Put it in the same room as the camera: Home shows it under the live view (button with four squares). If Ring does not answer within 5 seconds the command is cancelled and Home shows an error: the door never opens later |
| **Filtro chiamate vicini** | Switch | On = calls without video do not ring the doorbell. Off (default) = the doorbell always rings |
| **Chiamata altri appartamenti** | Motion sensor | Triggers for 15 s on every call without video, filter on or off |
| **Correzione immagine** | Switch | Image correction (contrast/brightness/gamma) for live view, snapshots and recordings |
| **Filtro audio** | Switch | Mains hum filter on the audio sent to Home |
| **Registrazione chiamate** | Switch | Records calls with video and live views (off by default) |
| **Ultime chiamate** | Camera | Only while recording is on: plays the last recordings in a loop, newest first |
| **Allarme critico** | Switch | Turns on the critical alert below (off by default) |
| **Ripetizione campanello** | Switch | Rings the doorbell again every few seconds (off by default) |
| **Chiamata citofono** | Leak sensor | Used as a critical alert: Home sends critical notifications for leak sensors, which sound even with the phone muted or in a Focus |

Accessory names are Italian nouns on purpose: the Italian Home app makes the status word agree with the accessory name. They can be renamed in Home.

With the filter on, the doorbell rings after the analysis (a few seconds of delay); if the analysis fails it rings anyway.

## Alerts that are hard to miss

A doorbell notification is a short sound. Two optional extras make a call harder to miss:

- **Allarme critico**: the leak sensor *Chiamata citofono* reports a leak, so Home sends a critical alert. [community: Home critical alerts for Homebridge sensors] The notification text is Home's leak text, and you may need to allow critical alerts for Home in the iPhone settings.
- **Ripetizione campanello**: the doorbell rings again every `intervalloRipetizione` seconds (default 2).

Both follow the doorbell: the video filter decides first (filter off = every call, filter on = only calls with video), and they stop when you open the live view or the door, or after `secondiAllerta` seconds (default 30).

A truly phone-call-like screen is not possible: on iOS it is reserved to apps using Apple's call APIs, which HomeKit accessories cannot use.

## Image and audio

- **Image**: the Elvox camera gives an over-exposed picture. With *Correzione immagine* on, ffmpeg applies `eq` (contrast 1.6, brightness −0.25, gamma 0.75, all configurable) and the live view is re-encoded to H.264 Baseline. The live view is always re-encoded to a light video, because the original stream is too heavy for mobile networks (see `videoLeggero`).
- **Audio**: with *Filtro audio* on, the audio to Home goes through 24 notches 4 Hz wide on the multiples of 50 Hz (up to 1.2 kHz; −25 to −39 dB on the hum, about −2 dB in between), a 120 Hz high-pass, a 3.6 kHz low-pass and mild `afftdn` noise reduction. European 50 Hz mains only.

## Recordings and "Ultime chiamate"

With *Registrazione chiamate* on, the plugin records calls with video (up to 20 s, in the background: the doorbell does not wait) and live views opened from Home (up to 120 s). Each recording is re-encoded to H.264 Baseline with the image and audio corrections and with type, date and time written on the picture; recordings with black video are discarded. The last 4 are kept (configurable, 1–20) in `~/.homebridge/ring-intercom/registrazioni/`.

The date and time need an ffmpeg with the `drawtext` filter (the bundled `ffmpeg-for-homebridge` does not have it). The plugin looks for `/usr/local/bin/ffmpeg`, `/opt/homebrew/bin/ffmpeg` and `/usr/bin/ffmpeg`, or uses `ffmpegTextPath`; without one the recordings are saved without the text.

These are not HomeKit Secure Video recordings: they live on the Homebridge server.

## Installation

Install from the Homebridge UI (search for `homebridge-ring-intercom-filter`) or:

    npm install -g homebridge-ring-intercom-filter

Running it as a **child bridge** is recommended.

### Ring login

Open the plugin settings in the Homebridge UI, log in with your Ring email and password and enter the verification code. The refresh token is saved in the config and copied to `~/.homebridge/ring-intercom/token` (mode 600), where the plugin keeps it updated. Restart the child bridge afterwards.

Command line alternative (on the Homebridge server):

    ring-intercom-login [homebridge storage path]

The token is never printed or logged.

## Settings

| Option | Default | Meaning |
|---|---|---|
| `intercomName` | first intercom | Name of the Ring Intercom in the Ring app |
| `ffmpegPath` | ffmpeg-for-homebridge | ffmpeg used for analysis and streaming; if that binary is missing or lacks libx264/libopus, the system ffmpeg is used |
| `ffmpegTextPath` | auto | ffmpeg with drawtext for the recording timestamp |
| `secondiAnalisi` | 4 | Seconds of video analysed at every call (2–10). When the video is clearly there the doorbell rings earlier |
| `timeoutSecondi` | 15 | Maximum time for the analysis (5–30) |
| `sogliaContrasto` | 30 | Contrast (YHIGH − YLOW) above which the call has video |
| `sogliaKbps` | 60 | Video bitrate (kbit/s) above which the call has video |

When both are measured, a call has video only if contrast and bitrate are both above their thresholds.
| `secondiSensore` | 15 | Seconds the motion sensor stays on |
| `fotoDaTenere` | 60 | Call snapshots kept |
| `videoLeggero` | on | Light live video (at most 640x360, 15 fps, 150 kbit/s) for mobile networks. Off = at home the original Ring stream (about 1500 kbit/s) |
| `correzioneVideo`, `videoContrasto`, `videoLuminosita`, `videoGamma` | on, 1.6, −0.25, 0.75 | Image correction at first start (then the Home switch decides) |
| `filtroAudio` | on | Hum filter at first start |
| `registraChiamate` | off | Recording at first start |
| `durataRegistrazione` | 20 | Maximum length of a call recording (s) |
| `registrazioniDaTenere` | 4 | Recordings kept for *Ultime chiamate* |
| `allarmeCritico` | off | Critical alert at first start (then the Home switch decides) |
| `ripetizioneCampanello` | off | Doorbell repeat at first start |
| `secondiAllerta` | 30 | Maximum length of critical alert and repeat (5–120 s) |
| `intervalloRipetizione` | 2 | Seconds between repeated rings (2–30) |
| `logFfmpeg` | off | Writes ffmpeg reports to `ring-intercom/ffmpeg/` |
| `debug` | off | Debug logging (also of ring-client-api) |

## Files

In `~/.homebridge/ring-intercom/`: `token`, `stato.json` (switch states), `chiamate.json` (last 100 calls with contrast, bitrate and result), `notifiche.json` (last 50 raw Ring notifications), `foto/` (one frame per call), `registrazioni/`.

## Notes

- **Push notifications**: they need `@eneris/push-receiver` 4.4.0 or later; older versions cannot decrypt the Ring notifications ([dgreif/ring#1877](https://github.com/dgreif/ring/issues/1877)). ring-client-api 15 already uses it, so the resolve hook of the previous versions is gone. At start the log says whether the right version is in use. [verified]
- **Test call**: create an empty file `prova-chiamata` in `~/.homebridge/ring-intercom/` and the plugin behaves as if a call had arrived (analysis, doorbell, alerts), without Ring.
- **Ding subscription**: ring-client-api subscribes the intercom to dings once, only when Ring reports it as not subscribed, and possibly before the new push token is registered, so Ring can keep sending to an old token ([dgreif/ring#1824](https://github.com/dgreif/ring/pull/1824)). This plugin subscribes again 10 s after start, after every push token change and every 6 hours. [verified: no dings for a day, dings back after a fresh client and the re-subscription]
- **No ding notifications?** Ring limits how many client devices can receive push notifications, and every new login adds one. In the Ring app open *Control Center → Authorized Client Devices*, remove the old Homebridge entries (this plugin shows up as *Homebridge Ring Intercom Filter*), log in again from the plugin settings and restart the child bridge. See the [ring-client-api notification troubleshooting](https://github.com/dgreif/ring/wiki/Notification-Troubleshooting). At start the log says whether the push-receiver fix is active.
- The Home snapshot is the last frame saved from a call: the plugin never turns the video on just to refresh the thumbnail.
- The intercom digitises one video signal: opening the live view in the Ring app during the analysis seconds can make one of the two see black.
- Notifications of the Ring app on the phone cannot be filtered: to get only the filtered ones, turn off ding alerts in the Ring app and use Home.
- Log messages are in Italian.
- Tested on: Ring Intercom Video with Elvox 5601/800 (FDX analog), Homebridge 2.5, Node 24, macOS. [verified on one installation]

## License

MIT
