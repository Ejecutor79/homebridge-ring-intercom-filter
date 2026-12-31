/*
 * Telecamera HomeKit del videocitofono (adattata da homebridge-ring,
 * camera-source.ts, licenza MIT, https://github.com/dgreif/ring).
 * Video: ffmpeg lo ricodifica leggero (opzione videoLeggero, accesa di serie). Con l'opzione spenta e senza
 * correzione dell'immagine i pacchetti H.264 di Ring vanno a HomeKit cosi' come sono (SRTP).
 * Audio: ffmpeg converte l'audio di Ring in Opus per HomeKit e la voce
 * dall'iPhone verso il citofono (ReturnAudioTranscoder).
 * Istantanee: l'ultimo fotogramma salvato dall'analisi delle chiamate,
 * mai una visione dal vivo apposta (risparmio batteria).
 */
import fs from 'node:fs';
import path from 'node:path';
import { spawn } from 'node:child_process';
import { generateSrtpOptions, ReturnAudioTranscoder, RtpSplitter, reservePorts } from '@homebridge/camera-utils';
import { RtcpSenderInfo, RtcpSrPacket, RtpPacket, SrtpSession, SrtcpSession } from 'werift';
import { interval, merge, of, Subject } from 'rxjs';
import { debounceTime, delay, take } from 'rxjs/operators';
import { firstValueFrom } from 'rxjs';

import IMMAGINE_VUOTA from './media/nessuna-immagine.js';
// video leggero: dimensioni massime e banda (la telecamera del citofono e' 720x576 di bassa qualita')
const LEGGERO = { w: 640, h: 360, kbps: 150 };
const secondi = (t) => ((Date.now() - t) / 1000).toFixed(1);

/**
 * Un ffmpeg in piu' sulla stessa visione dal vivo (analisi, registrazione) che puo' finire da solo.
 * Con StreamingSession.startTranscoding l'uscita di un qualsiasi ffmpeg chiude tutta la sessione:
 * il limite di durata della registrazione interrompeva anche la visione dal vivo.
 * Restituisce { fine, ferma }: fine si risolve quando ffmpeg e' uscito; null se la chiamata e' gia' chiusa.
 */
export async function ffmpegIndipendente(sessione, { ffmpeg, uscita, stdout, log }) {
  if (sessione.hasEnded) return null;
  const [videoPort] = await reservePorts({ count: 2 });
  const [audioPort] = await reservePorts({ count: 2 });
  const sdp = await Promise.race([
    firstValueFrom(sessione.connection.onCallAnswered),
    firstValueFrom(sessione.onCallEnded),
  ]);
  if (!sdp || sessione.hasEnded) return null;
  const opus = sdp.toLowerCase().includes(' opus/');
  const ingresso = sdp.split('\nm=').slice(1).map((s) => `m=${s}`).join('\n')
    .replace(/m=audio \d+/, `m=audio ${audioPort}`)
    .replace(/m=video \d+/, `m=video ${videoPort}`);
  const ff = spawn(ffmpeg, [
    '-hide_banner', '-loglevel', 'error', '-protocol_whitelist', 'pipe,udp,rtp,file,crypto',
    ...(opus ? ['-acodec', 'libopus'] : []), '-f', 'sdp', '-i', 'pipe:0', ...uscita,
  ], { stdio: ['pipe', 'pipe', 'pipe'] });
  ff.stdout.on('data', (d) => stdout?.(d));
  ff.stderr.on('data', (d) => log?.debug('ffmpeg:', String(d).trim()));
  ff.stdin.on('error', () => {});
  const invii = [
    sessione.onAudioRtp.subscribe((rtp) => { sessione.audioSplitter.send(rtp.serialize(), { port: audioPort }).catch(() => {}); }),
    sessione.onVideoRtp.subscribe((rtp) => { sessione.videoSplitter.send(rtp.serialize(), { port: videoPort }).catch(() => {}); }),
  ];
  let uscito = false;
  let forzatura;
  const fine = new Promise((resolve) => {
    const chiudi = () => {
      if (uscito) return;
      uscito = true;
      clearTimeout(forzatura);
      invii.forEach((i) => i.unsubscribe());
      resolve();
    };
    ff.on('close', chiudi);
    ff.on('error', (e) => { log?.warn('ffmpeg:', e?.message || e); chiudi(); });
  });
  const ferma = () => {
    if (!uscito && !forzatura) {
      ff.kill('SIGTERM');
      forzatura = setTimeout(() => ff.kill('SIGKILL'), 2000);
    }
    return fine;
  };
  sessione.onCallEnded.pipe(take(1)).subscribe(ferma);
  ff.stdin.end(ingresso);
  // un fotogramma chiave ora che ffmpeg parte, e un altro quando e' di sicuro in ascolto
  sessione.requestKeyFrame();
  setTimeout(() => { if (!uscito && !sessione.hasEnded) sessione.requestKeyFrame(); }, 1000);
  return { fine, ferma };
}

function sessionConfig(srtp) {
  return {
    keys: {
      localMasterKey: srtp.srtpKey, localMasterSalt: srtp.srtpSalt,
      remoteMasterKey: srtp.srtpKey, remoteMasterSalt: srtp.srtpSalt,
    },
    profile: 1,
  };
}

class SessioneHomeKit {
  constructor(hap, log, ffmpegPath, sessione, prepareRequest, inizio, filtri = {}) {
    this.log = log;
    this.ffmpegPath = ffmpegPath;
    this.filtri = filtri;
    this.sessione = sessione;
    this.prepareRequest = prepareRequest;
    this.inizio = inizio;
    this.audioSsrc = hap.CameraController.generateSynchronisationSource();
    this.videoSsrc = hap.CameraController.generateSynchronisationSource();
    this.audioSrtp = generateSrtpOptions();
    this.videoSrtp = generateSrtpOptions();
    this.audioSplitter = new RtpSplitter();
    this.videoSplitter = new RtpSplitter();
    this.audioConvertitoSplitter = new RtpSplitter();

    const { targetAddress, video: { port: videoPort } } = prepareRequest;
    const rtcp = new SrtcpSession(sessionConfig(this.videoSrtp));
    const ritorno = new Subject();
    this.videoSplitter.addMessageHandler(() => { ritorno.next(null); return null; });
    this.audioSplitter.addMessageHandler(() => { ritorno.next(null); return null; });
    // se HomeKit smette di mandare pacchetti (app chiusa) si chiude la sessione
    sessione.addSubscriptions(
      merge(of(true).pipe(delay(15000)), ritorno).pipe(debounceTime(5000)).subscribe(() => {
        this.log.info(`Visione dal vivo inattiva, chiusa (${secondi(inizio)} s).`);
        sessione.stop();
      }),
      // RTCP vuoto ogni 0,5 s: senza, HomeKit chiude lo stream dopo 30 s
      interval(500).subscribe(() => {
        const sr = new RtcpSrPacket({
          ssrc: this.videoSsrc,
          senderInfo: new RtcpSenderInfo({ ntpTimestamp: BigInt(0), packetCount: 0, octetCount: 0, rtpTimestamp: 0 }),
        });
        this.videoSplitter.send(rtcp.encrypt(sr.serialize()), { port: videoPort, address: targetAddress }).catch(() => {});
      }),
    );
  }

  ascoltaAudio(request) {
    const { targetAddress, audio: { port } } = this.prepareRequest;
    const passo = request.audio.sample_rate * request.audio.packet_time;
    const srtp = new SrtpSession(sessionConfig(this.audioSrtp));
    let ts;
    this.audioConvertitoSplitter.addMessageHandler(({ message }) => {
      const rtp = RtpPacket.deSerialize(message);
      if (!ts) ts = rtp.header.timestamp;
      rtp.header.timestamp = ts % 0xffffffff;
      ts += passo;
      this.audioSplitter.send(srtp.encrypt(rtp.payload, rtp.header), { port, address: targetAddress }).catch(() => {});
      return null;
    });
  }

  async attiva(request) {
    let primo = true;
    const v = request.video;
    this.log.info(`Casa chiede video ${v.width}x${v.height} ${v.fps} fps, profilo ${v.profile}, livello ${v.level}, pt ${v.pt}.`);
    this.sessione.connection?.onCallAnswered?.pipe(take(1)).subscribe((sdp) => {
      const righe = String(sdp).split(/\r?\n/).filter((l) => /^m=video|^a=(rtpmap|fmtp):\d+ /.test(l) && !/opus|PCMU|telephone|rtx|red|ulpfec/i.test(l));
      this.log.info('Video offerto da Ring: ' + righe.slice(0, 6).join(' | '));
    });
    const { targetAddress, video: { port: videoPort } } = this.prepareRequest;
    // Ring manda circa 1500 kbit/s: in rete mobile arriva a scatti, in ritardo o per niente. Quello che chiede
    // Casa non basta per capirlo (in rete mobile si e' visto sia 640x360 sia 1280x720): di serie e' sempre leggero.
    const ridotto = this.filtri.leggero || v.width < 1280;
    if (this.filtri.immagine || ridotto) {
      // video ricodificato da ffmpeg con la correzione dell'immagine, mandato direttamente a Casa (SRTP)
      this.sessione.addSubscriptions(this.sessione.onVideoRtp.subscribe(() => {
        if (primo) { primo = false; this.log.info(`Video dal citofono arrivato (${secondi(this.inizio)} s), ricodificato${this.filtri.immagine ? ' con correzione immagine' : ''}.`); }
      }));
      const chiave = Buffer.concat([this.videoSrtp.srtpKey, this.videoSrtp.srtpSalt]).toString('base64');
      // dimensioni, fotogrammi e banda come li chiede Casa: da fuori casa (tramite l'hub) chiede
      // meno banda e uno stream piu' grosso non arriva al telefono
      const kbps = Math.min(request.video.max_bit_rate || 800, this.filtri.leggero ? LEGGERO.kbps : Infinity);
      // con poca banda meno fotogrammi, cosi' ognuno resta leggibile
      const fps = Math.min(kbps < 200 ? 15 : 25, request.video.fps || 25);
      const w = Math.min(request.video.width || 1280, this.filtri.leggero ? LEGGERO.w : Infinity);
      const h = Math.min(request.video.height || 720, this.filtri.leggero ? LEGGERO.h : Infinity);
      this.log.info(`Video ricodificato per Casa: ${w}x${h}, ${fps} fps, ${kbps} kbit/s.`);
      this.sessione.startTranscoding({
        audio: ['-an'],
        video: [
          '-vf', `${this.filtri.immagine ? `${this.filtri.immagine},` : ''}scale=${w}:${h}:force_original_aspect_ratio=decrease:force_divisible_by=2,format=yuv420p`,
          '-c:v', 'libx264', '-preset', ridotto ? 'veryfast' : 'ultrafast', '-tune', 'zerolatency',
          '-profile:v', 'baseline', '-level:v', '3.1',
          '-r', String(fps), '-g', String(fps * 2),
          '-b:v', `${kbps}k`, '-maxrate', `${kbps}k`, '-bufsize', `${ridotto ? kbps : kbps * 2}k`,
          '-payload_type', String(request.video.pt), '-ssrc', String(this.videoSsrc),
        ],
        output: [
          '-f', 'rtp', '-srtp_out_suite', 'AES_CM_128_HMAC_SHA1_80', '-srtp_out_params', chiave,
          `srtp://${targetAddress}:${videoPort}?rtcpport=${videoPort}&pkt_size=${request.video.mtu || 1316}`,
        ],
      }).catch((e) => this.log.error('Video ricodificato non riuscito:', e?.message || e));
    } else {
      const srtp = new SrtpSession(sessionConfig(this.videoSrtp));
      this.sessione.addSubscriptions(this.sessione.onVideoRtp.subscribe((originale) => {
        // copia: il pacchetto e' condiviso con la registrazione, che con un altro payload type lo scartava
        const { header, payload } = RtpPacket.deSerialize(originale.serialize());
        header.ssrc = this.videoSsrc;
        header.payloadType = request.video.pt;
        if (primo) { primo = false; this.log.info(`Video dal citofono arrivato (${secondi(this.inizio)} s).`); }
        this.videoSplitter.send(srtp.encrypt(payload, header), { port: videoPort, address: targetAddress }).catch(() => {});
      }));
    }

    const transcodifica = this.sessione.startTranscoding({
      input: ['-vn'],
      audio: [
        ...(this.filtri.suono ? ['-af', this.filtri.suono] : []),
        '-acodec', 'libopus', '-application', 'lowdelay',
        '-frame_duration', String(request.audio.packet_time),
        '-flags', '+global_header',
        '-ar', `${request.audio.sample_rate}k`,
        '-b:a', `${request.audio.max_bit_rate}k`,
        '-bufsize', `${request.audio.max_bit_rate * 4}k`,
        '-ac', `${request.audio.channel}`,
        '-payload_type', String(request.audio.pt),
        '-ssrc', String(this.audioSsrc),
        '-f', 'rtp', `rtp://127.0.0.1:${await this.audioConvertitoSplitter.portPromise}`,
      ],
      video: false,
      output: [],
    });
    // con "Registrazione chiamate": video e audio originali della visione dal vivo (massimo 120 s)
    if (this.filtri.registra) {
      const { file, secondi: durata, alTermine } = this.filtri.registra;
      ffmpegIndipendente(this.sessione, {
        ffmpeg: this.ffmpegPath,
        log: this.log,
        uscita: ['-c:a', 'aac', '-b:a', '96k', '-c:v', 'copy', '-t', String(durata), '-f', 'mpegts', '-y', file],
      }).then((r) => r?.fine).then(alTermine).catch((e) => this.log.warn('Registrazione:', e?.message || e));
    }

    let altoparlante = false;
    const vocePronta = new RtpSplitter(({ message }) => {
      if (!altoparlante) { altoparlante = true; this.sessione.activateCameraSpeaker(); }
      try { this.sessione.sendAudioPacket(RtpPacket.deSerialize(message)); } catch { /* pacchetto scartato */ }
      return null;
    });
    const voce = new ReturnAudioTranscoder({
      prepareStreamRequest: this.prepareRequest,
      startStreamRequest: request,
      incomingAudioOptions: { ssrc: this.audioSsrc, rtcpPort: 0 },
      outputArgs: [
        '-acodec', 'libopus', '-application', 'lowdelay', '-frame_duration', '60',
        '-flags', '+global_header', '-ar', '48k', '-b:a', '48k', '-bufsize', '192k', '-ac', '2',
        '-f', 'rtp', `rtp://127.0.0.1:${await vocePronta.portPromise}`,
      ],
      ffmpegPath: this.ffmpegPath,
      logger: { info: (m) => this.log.debug(m), error: (m) => this.log.debug(m) },
      logLabel: 'Voce verso il citofono',
      returnAudioSplitter: this.audioSplitter,
    });
    this.sessione.onCallEnded.pipe(take(1)).subscribe(() => { voce.stop(); vocePronta.close(); });

    this.ascoltaAudio(request);
    await voce.start();
    await transcodifica;
  }

  stop() {
    this.audioSplitter.close();
    this.audioConvertitoSplitter.close();
    this.videoSplitter.close();
    this.sessione.stop();
  }
}

export class Telecamera {
  /**
   * piattaforma deve offrire: nuovaSessione(), fermaAnalisi(), fotoPerIstantanea(), ffmpeg
   */
  constructor(piattaforma) {
    this.p = piattaforma;
    this.log = piattaforma.log;
    this.sessioni = {};
    const hap = piattaforma.hap;
    this.controller = new hap.DoorbellController({
      cameraStreamCount: 2,
      delegate: this,
      streamingOptions: {
        supportedCryptoSuites: [hap.SRTPCryptoSuites.AES_CM_128_HMAC_SHA1_80],
        video: {
          resolutions: [
            [1280, 720, 30], [1024, 768, 30], [720, 576, 25], [640, 480, 30], [640, 360, 30],
            [480, 360, 30], [480, 270, 30], [320, 240, 30], [320, 240, 15], [320, 180, 30],
          ],
          codec: { profiles: [hap.H264Profile.BASELINE], levels: [hap.H264Level.LEVEL3_1] },
        },
        audio: {
          twoWayAudio: true,
          codecs: [
            { type: hap.AudioStreamingCodecType.OPUS, samplerate: hap.AudioStreamingSamplerate.KHZ_8 },
            { type: hap.AudioStreamingCodecType.OPUS, samplerate: hap.AudioStreamingSamplerate.KHZ_16 },
            { type: hap.AudioStreamingCodecType.OPUS, samplerate: hap.AudioStreamingSamplerate.KHZ_24 },
          ],
        },
      },
    });
  }

  async handleSnapshotRequest(request, callback) {
    try {
      const leggi = (f) => { try { return f ? fs.readFileSync(f) : null; } catch { return null; } };
      // il fotogramma in corso puo' essere spostato in foto/ proprio ora: allora si richiede l'ultimo salvato
      // senza chiamate recenti un'immagine fissa: con un errore Casa mostra la telecamera come non raggiungibile
      const foto = leggi(await this.p.fotoPerIstantanea()) || leggi(await this.p.fotoPerIstantanea());
      callback(undefined, foto || IMMAGINE_VUOTA);
    } catch (e) {
      callback(e);
    }
  }

  async prepareStream(request, callback) {
    const inizio = Date.now();
    this.log.info('Visione dal vivo richiesta da Casa...');
    this.p.fermaAllerta?.('visione dal vivo aperta');
    try {
      await this.p.fermaAnalisi();
      const sessione = await this.p.nuovaSessione();
      const s = new SessioneHomeKit(this.p.hap, this.log, this.p.ffmpeg, sessione, request, inizio,
        {
          immagine: this.p.filtroImmagine,
          leggero: this.p.opz.videoLeggero,
          suono: this.p.filtroSuono,
          registra: this.p.stato.registra ? this.registrazioneVisione() : null,
        });
      this.sessioni[request.sessionID] = s;
      this.log.info(`Collegamento a Ring pronto (${secondi(inizio)} s).`);
      callback(undefined, {
        audio: { port: await s.audioSplitter.portPromise, ssrc: s.audioSsrc, srtp_key: s.audioSrtp.srtpKey, srtp_salt: s.audioSrtp.srtpSalt },
        video: { port: await s.videoSplitter.portPromise, ssrc: s.videoSsrc, srtp_key: s.videoSrtp.srtpKey, srtp_salt: s.videoSrtp.srtpSalt },
      });
    } catch (e) {
      this.log.error('Visione dal vivo non avviata:', e?.message || e);
      callback(e);
    }
  }

  async handleStreamRequest(request, callback) {
    const s = this.sessioni[request.sessionID];
    if (!s) return callback(new Error('Sessione non trovata'));
    if (request.type === 'start') {
      try {
        await s.attiva(request);
        this.log.info(`Visione dal vivo attiva (${secondi(s.inizio)} s).`);
      } catch (e) {
        this.log.error('Visione dal vivo non riuscita:', e?.message || e);
        return callback(new Error('Visione dal vivo non riuscita'));
      }
    } else if (request.type === 'stop') {
      this.log.info('Visione dal vivo chiusa.');
      s.stop();
      delete this.sessioni[request.sessionID];
    }
    callback();
  }

  registrazioneVisione() {
    const id = adesso();
    const file = path.join(this.p.dir, 'tmp', `${id}-visione.ts`);
    fs.mkdirSync(path.dirname(file), { recursive: true });
    return {
      file,
      secondi: 120,
      alTermine: () => this.p.finalizzaRegistrazione(file, id, 'Visione').catch((e) => this.log.warn('Registrazione:', e?.message || e)),
    };
  }

  suona() {
    this.controller.ringDoorbell();
  }
}

function adesso(d = new Date()) {
  const p = (n) => String(n).padStart(2, '0');
  return `${d.getFullYear()}${p(d.getMonth() + 1)}${p(d.getDate())}-${p(d.getHours())}${p(d.getMinutes())}${p(d.getSeconds())}`;
}

/*
 * Telecamera "Ultime chiamate": quando la si apre in Casa riproduce in sequenza (e in ciclo)
 * le registrazioni salvate, dalla piu' recente. Il video e' gia' H.264 Baseline con data e ora
 * scritte nell'immagine e va a Casa cosi' com'e'; l'audio e' convertito in Opus.
 */
export class Riproduzione {
  constructor(piattaforma) {
    this.p = piattaforma;
    this.log = piattaforma.log;
    this.sessioni = {};
    const hap = piattaforma.hap;
    this.hap = hap;
    this.controller = new hap.CameraController({
      cameraStreamCount: 2,
      delegate: this,
      streamingOptions: {
        supportedCryptoSuites: [hap.SRTPCryptoSuites.AES_CM_128_HMAC_SHA1_80],
        video: {
          resolutions: [[1280, 720, 30], [720, 576, 25], [640, 480, 30], [640, 360, 30], [480, 360, 30], [320, 240, 15]],
          codec: { profiles: [hap.H264Profile.BASELINE], levels: [hap.H264Level.LEVEL3_1] },
        },
        audio: {
          codecs: [
            { type: hap.AudioStreamingCodecType.OPUS, samplerate: hap.AudioStreamingSamplerate.KHZ_16 },
            { type: hap.AudioStreamingCodecType.OPUS, samplerate: hap.AudioStreamingSamplerate.KHZ_24 },
          ],
        },
      },
    });
  }

  async handleSnapshotRequest(request, callback) {
    try {
      const ultima = this.p.registrazioni()[0];
      const jpg = ultima && ultima.replace(/\.ts$/, '.jpg');
      callback(undefined, jpg && fs.existsSync(jpg) ? fs.readFileSync(jpg) : IMMAGINE_VUOTA);
    } catch (e) {
      callback(e);
    }
  }

  async prepareStream(request, callback) {
    try {
      const [videoPort] = await reservePorts({ count: 1 });
      const s = {
        videoSrtp: generateSrtpOptions(),
        audioSrtp: generateSrtpOptions(),
        videoSsrc: this.hap.CameraController.generateSynchronisationSource(),
        audioSsrc: this.hap.CameraController.generateSynchronisationSource(),
        audioSplitter: new RtpSplitter(),
        convertitoSplitter: new RtpSplitter(),
        videoPort,
        prepare: request,
      };
      this.sessioni[request.sessionID] = s;
      callback(undefined, {
        audio: { port: await s.audioSplitter.portPromise, ssrc: s.audioSsrc, srtp_key: s.audioSrtp.srtpKey, srtp_salt: s.audioSrtp.srtpSalt },
        video: { port: videoPort, ssrc: s.videoSsrc, srtp_key: s.videoSrtp.srtpKey, srtp_salt: s.videoSrtp.srtpSalt },
      });
    } catch (e) {
      callback(e);
    }
  }

  async handleStreamRequest(request, callback) {
    const s = this.sessioni[request.sessionID];
    if (!s) return callback(new Error('Sessione non trovata'));
    if (request.type === 'start') {
      try {
        await this.avvia(s, request);
      } catch (e) {
        this.log.error('Riproduzione non avviata:', e?.message || e);
        return callback(e);
      }
    } else if (request.type === 'stop') {
      this.chiudi(s);
      delete this.sessioni[request.sessionID];
    }
    callback();
  }

  async avvia(s, request) {
    const { targetAddress, video: { port: vPort }, audio: { port: aPort } } = s.prepare;
    const elenco = this.p.registrazioni();
    const chiaveV = Buffer.concat([s.videoSrtp.srtpKey, s.videoSrtp.srtpSalt]).toString('base64');
    const uscitaVideo = [
      '-payload_type', String(request.video.pt), '-ssrc', String(s.videoSsrc),
      '-f', 'rtp', '-srtp_out_suite', 'AES_CM_128_HMAC_SHA1_80', '-srtp_out_params', chiaveV,
      `srtp://${targetAddress}:${vPort}?rtcpport=${vPort}&pkt_size=${request.video.mtu || 1316}`,
    ];
    let args;
    if (elenco.length) {
      const lista = path.join(this.p.dir, 'tmp', 'riproduzione.txt');
      fs.mkdirSync(path.dirname(lista), { recursive: true });
      fs.writeFileSync(lista, elenco.map((f) => `file '${f.replace(/'/g, "'\\''")}'`).join('\n') + '\n');
      // audio Opus su una porta locale: i tempi dei pacchetti si correggono prima di mandarli a Casa
      const passo = request.audio.sample_rate * request.audio.packet_time;
      const srtpA = new SrtpSession(sessionConfig(s.audioSrtp));
      let ts;
      s.convertitoSplitter.addMessageHandler(({ message }) => {
        const rtp = RtpPacket.deSerialize(message);
        if (!ts) ts = rtp.header.timestamp;
        rtp.header.timestamp = ts % 0xffffffff;
        ts += passo;
        s.audioSplitter.send(srtpA.encrypt(rtp.payload, rtp.header), { port: aPort, address: targetAddress }).catch(() => {});
        return null;
      });
      args = [
        '-hide_banner', '-loglevel', 'error', '-re', '-stream_loop', '-1', '-f', 'concat', '-safe', '0', '-i', lista,
        '-map', '0:v:0', '-c:v', 'copy', ...uscitaVideo,
        '-map', '0:a:0?', '-c:a', 'libopus', '-application', 'lowdelay',
        '-frame_duration', String(request.audio.packet_time), '-ar', `${request.audio.sample_rate}k`,
        '-b:a', `${request.audio.max_bit_rate}k`, '-ac', '1',
        '-payload_type', String(request.audio.pt), '-ssrc', String(s.audioSsrc),
        '-f', 'rtp', `rtp://127.0.0.1:${await s.convertitoSplitter.portPromise}`,
      ];
      this.log.info(`Riproduzione delle ultime chiamate: ${elenco.length} registrazioni.`);
    } else {
      args = [
        '-hide_banner', '-loglevel', 'error', '-re', '-loop', '1', '-r', '5', '-i', this.fileVuoto(),
        '-map', '0:v', '-c:v', 'libx264', '-preset', 'ultrafast', '-tune', 'stillimage', '-profile:v', 'baseline',
        '-pix_fmt', 'yuv420p', '-r', '5', '-g', '10', '-b:v', '300k', ...uscitaVideo,
      ];
      this.log.info('Riproduzione delle ultime chiamate: nessuna registrazione salvata.');
    }
    s.ff = spawn(this.p.ffmpeg, args, { stdio: ['ignore', 'ignore', 'pipe'] });
    s.ff.stderr.on('data', (d) => this.log.debug('ffmpeg riproduzione:', String(d).trim()));
    s.ff.on('exit', (code) => { if (code && !s.chiusa) this.log.warn(`Riproduzione: ffmpeg uscito con codice ${code}.`); });
  }

  // l'immagine grigia come file, per ffmpeg
  fileVuoto() {
    const f = path.join(this.p.dir, 'tmp', 'nessuna-immagine.jpg');
    if (!fs.existsSync(f)) {
      fs.mkdirSync(path.dirname(f), { recursive: true });
      fs.writeFileSync(f, IMMAGINE_VUOTA);
    }
    return f;
  }

  chiudiTutto() {
    for (const [id, s] of Object.entries(this.sessioni)) {
      this.chiudi(s);
      delete this.sessioni[id];
    }
  }

  chiudi(s) {
    s.chiusa = true;
    try { s.ff?.kill('SIGKILL'); } catch { /* gia' chiuso */ }
    s.audioSplitter.close();
    s.convertitoSplitter.close();
  }
}
