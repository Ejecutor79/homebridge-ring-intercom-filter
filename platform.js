/*
 * homebridge-ring-intercom-filter - Ring Intercom Video in Apple Casa
 * con un filtro per le chiamate destinate agli altri appartamenti.
 *
 * Idea (osservata per un anno sull'impianto dell'autore): con il citofono Elvox le chiamate
 * per gli altri appartamenti arrivano al Ring SENZA video, quelle per il
 * proprio appartamento CON il video. A ogni chiamata il plugin apre per
 * qualche secondo la visione dal vivo (WebRTC, come l'app Ring), misura il
 * contrasto delle immagini con ffmpeg (signalstats) e il flusso video, e
 * decide se c'e' un'immagine vera o solo nero.
 *
 * Accessori in Casa:
 *   Citofono                      videocitofono HomeKit (immagine nella notifica,
 *                                 visione dal vivo con audio nei due sensi)
 *                                 + serratura "Portone" + batteria
 *   Filtro chiamate vicini        interruttore: acceso = le chiamate senza
 *                                 video non fanno suonare il campanello
 *   Chiamata altri appartamenti   sensore di movimento: scatta per 15 s
 *                                 quando arriva una chiamata senza video
 *
 * Filtro spento: il campanello suona subito a ogni chiamata, l'analisi gira
 * lo stesso e fa scattare solo il sensore (utile per le prove).
 * Filtro acceso: il campanello suona dopo l'analisi, solo se c'e' video;
 * se l'analisi non riesce, suona comunque (nel dubbio meglio suonare).
 *
 * File in ~/.homebridge/ring-intercom/: token (permessi 600), stato.json,
 * chiamate.json (ultime 100 chiamate con misure ed esito), notifiche.json
 * (ultime 50 notifiche grezze di Ring), foto/ (fotogramma di ogni chiamata).
 */
import fs from 'node:fs';
import { execFile, execFileSync } from 'node:child_process';
import { promisify } from 'node:util';
import { createHash } from 'node:crypto';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { appApi, commandsApi, RingRestClient } from 'ring-client-api/rest-client';
import { setFfmpegPath } from 'ring-client-api/ffmpeg';
import { useLogger, enableDebug } from 'ring-client-api/util';
import loggerPush from '@eneris/push-receiver/dist/utils/logger.js';
import { defaultFfmpegPath } from '@homebridge/camera-utils';

// Moduli del video (ring-client-api completo, werift, camera.js): si caricano in caricaVideo(),
// solo dopo un accesso riuscito a Ring. Senza login il plugin resta leggero.
let RingApi, StreamingSession, WebrtcConnection, Telecamera, Riproduzione, ffmpegIndipendente;

const esegui = promisify(execFile);
// ffmpeg con drawtext per scrivere data e ora (ffmpeg-for-homebridge non ce l'ha) e font da usare
const FFMPEG_TESTO = ['/usr/local/bin/ffmpeg', '/opt/homebrew/bin/ffmpeg', '/usr/bin/ffmpeg'];
const FONT = ['/System/Library/Fonts/Supplemental/Arial.ttf', '/Library/Fonts/Arial.ttf',
  '/usr/share/fonts/truetype/dejavu/DejaVuSans.ttf', '/usr/share/fonts/dejavu/DejaVuSans.ttf',
  'C:\\Windows\\Fonts\\arial.ttf'];

const PLUGIN_NAME = 'homebridge-ring-intercom-filter';
const PLATFORM_NAME = 'RingIntercomFilter';

// Oltre questo tempo il comando di apertura viene abbandonato: il portone non deve mai aprirsi in ritardo.
// Deve restare sotto i 9 s dopo i quali Homebridge smette di aspettare l'accessorio.
const SCADENZA_APERTURA_MS = 5000;

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const clamp = (v, lo, hi, def) => {
  const n = Number(v);
  return Number.isFinite(n) ? Math.min(hi, Math.max(lo, n)) : def;
};
const timestamp = (d = new Date()) => {
  const p = (n) => String(n).padStart(2, '0');
  return `${d.getFullYear()}${p(d.getMonth() + 1)}${p(d.getDate())}-${p(d.getHours())}${p(d.getMinutes())}${p(d.getSeconds())}`;
};
const oraLocale = (d = new Date()) => d.toLocaleString('it-IT', { hour12: false });

function readJson(file, def) {
  try { return JSON.parse(fs.readFileSync(file, 'utf8')); } catch { return def; }
}
function writeJson(file, data) {
  const tmp = file + '.tmp';
  fs.writeFileSync(tmp, JSON.stringify(data, null, 2));
  fs.renameSync(tmp, file);
}

// WebrtcConnection non e' esportata dal pacchetto: la si carica dal file.
async function caricaVideo() {
  ({ RingApi } = await import('ring-client-api'));
  ({ StreamingSession } = await import('ring-client-api/streaming/streaming-session'));
  ({ Telecamera, Riproduzione, ffmpegIndipendente } = await import('./camera.js'));
  WebrtcConnection = await loadWebrtcConnection();
}
async function loadWebrtcConnection() {
  const index = fileURLToPath(import.meta.resolve('ring-client-api'));
  const file = path.join(path.dirname(index), 'streaming', 'webrtc-connection.js');
  return (await import(pathToFileURL(file).href)).WebrtcConnection;
}

// Legge l'uscita del filtro metadata=print di ffmpeg (una riga per valore).
export function parseSignalStats(text) {
  const frames = [];
  let cur = null;
  for (const line of String(text).split('\n')) {
    if (line.startsWith('frame:')) { cur = {}; frames.push(cur); continue; }
    const m = line.match(/lavfi\.signalstats\.(YAVG|YLOW|YHIGH|YMIN|YMAX)=([\d.]+)/);
    if (m && cur) cur[m[1]] = Number(m[2]);
  }
  const ok = frames.filter((f) => Number.isFinite(f.YLOW) && Number.isFinite(f.YHIGH));
  if (!ok.length) return null;
  return {
    fotogrammi: ok.length,
    contrasto: Math.max(...ok.map((f) => f.YHIGH - f.YLOW)),
    luminanza: Math.max(...ok.map((f) => f.YAVG ?? 0)),
  };
}

// Decisione anticipata: il video e' gia' certo e il campanello non deve aspettare il resto dell'analisi.
// Servono tutte e due le misure e un flusso di almeno 3 volte la soglia: i primi istanti pesano di piu'
// sulla media, e una chiamata dei vicini (circa 35 kbit in tutto) non ci arriva. Nel dubbio si aspetta.
export function videoCerto(misure, soglie) {
  return !!misure.stats && misure.stats.fotogrammi >= 2 && misure.stats.contrasto >= soglie.contrasto
    && misure.pacchetti >= 5 && misure.kbps >= soglie.kbps * 3;
}

// Decisione: true = c'e' video, false = solo nero, null = non verificabile.
// Video vero = contrasto E flusso sopra soglia (quando ci sono tutti e due). Con la visione dal vivo
// aperta al momento della chiamata si sono visti fotogrammi chiari con contrasto 55 ma solo 39 kbit/s.
export function decidi(misure, soglie) {
  const conFlusso = misure.pacchetti >= 5 && misure.kbps !== null && misure.kbps !== undefined;
  if (misure.stats && conFlusso) return misure.stats.contrasto >= soglie.contrasto && misure.kbps >= soglie.kbps;
  if (misure.stats) return misure.stats.contrasto >= soglie.contrasto;
  if (conFlusso) return misure.kbps >= soglie.kbps;
  return null;
}

class RingIntercomFilterPlatform {
  constructor(log, config, api) {
    this.log = log;
    this.config = config || {};
    this.api = api;
    this.hap = api.hap;
    this.cached = new Map();
    this.analisiInCorso = false;
    this.ultimaChiamata = 0;

    this.dir = path.join(api.user.storagePath(), 'ring-intercom');
    this.fotoDir = path.join(this.dir, 'foto');
    fs.mkdirSync(this.fotoDir, { recursive: true });
    this.tokenFile = path.join(this.dir, 'token');
    this.statoFile = path.join(this.dir, 'stato.json');
    this.chiamateFile = path.join(this.dir, 'chiamate.json');
    this.notificheFile = path.join(this.dir, 'notifiche.json');
    this.stato = readJson(this.statoFile, { filtroAttivo: false });

    this.opz = {
      secondiAnalisi: clamp(this.config.secondiAnalisi, 2, 10, 4),
      timeoutSecondi: clamp(this.config.timeoutSecondi, 5, 30, 15),
      sogliaContrasto: clamp(this.config.sogliaContrasto, 1, 255, 30),
      sogliaKbps: clamp(this.config.sogliaKbps, 1, 5000, 60),
      secondiSensore: clamp(this.config.secondiSensore, 5, 120, 15),
      fotoDaTenere: clamp(this.config.fotoDaTenere, 0, 500, 60),
      videoLeggero: this.config.videoLeggero !== false,
      correzioneVideo: this.config.correzioneVideo !== false,
      videoContrasto: clamp(this.config.videoContrasto, 0.5, 3, 1.6),
      videoLuminosita: clamp(this.config.videoLuminosita, -1, 1, -0.25),
      videoGamma: clamp(this.config.videoGamma, 0.3, 3, 0.75),
      filtroAudio: this.config.filtroAudio !== false,
      registraChiamate: this.config.registraChiamate === true,
      allarmeCritico: this.config.allarmeCritico === true,
      ripetizioneCampanello: this.config.ripetizioneCampanello === true,
      secondiAllerta: clamp(this.config.secondiAllerta, 5, 120, 30),
      intervalloRipetizione: clamp(this.config.intervalloRipetizione, 2, 30, 2),
      durataRegistrazione: clamp(this.config.durataRegistrazione, 5, 120, 20),
      registrazioniDaTenere: clamp(this.config.registrazioniDaTenere, 1, 20, 4),
    };
    this.regDir = path.join(this.dir, 'registrazioni');
    fs.mkdirSync(this.regDir, { recursive: true });
    // stato degli interruttori "Correzione immagine" e "Filtro audio" (all'inizio dalle impostazioni)
    if (this.stato.miglioraVideo === undefined) this.stato.miglioraVideo = this.opz.correzioneVideo;
    if (this.stato.miglioraAudio === undefined) this.stato.miglioraAudio = this.opz.filtroAudio;
    if (this.stato.registra === undefined) this.stato.registra = this.opz.registraChiamate;
    if (this.stato.allarme === undefined) this.stato.allarme = this.opz.allarmeCritico;
    if (this.stato.ripeti === undefined) this.stato.ripeti = this.opz.ripetizioneCampanello;

    api.on('didFinishLaunching', () => {
      this.avvia().catch((e) => {
        const msg = e?.message || String(e);
        this.log.error('Avvio non riuscito:', msg);
        if (/refresh token/i.test(msg) && !/has been kept/i.test(msg)) this.log.error('Login Ring non valido o scaduto: rifai il login dalle impostazioni del plugin (o con ring-intercom-login) e riavvia Homebridge.');
      });
    });
    api.on('shutdown', () => { try { this.ring?.disconnect(); } catch { /* niente */ } });
  }

  // filtri ffmpeg: immagine sovraesposta della telecamera Elvox, ronzio della linea analogica
  get filtroImmagine() {
    return this.stato.miglioraVideo
      ? `eq=contrast=${this.opz.videoContrasto}:brightness=${this.opz.videoLuminosita}:gamma=${this.opz.videoGamma}`
      : null;
  }

  get filtroSuono() {
    // ronzio di rete: 50 Hz con le armoniche fino a 1,2 kHz (misurato il 11/12/2026), tagli stretti che
    // lasciano la voce, piu' passa-alto, passa-basso e riduzione del rumore
    if (!this.stato.miglioraAudio) return null;
    // tagli larghi 4 Hz sui multipli di 50 Hz: con la larghezza in proporzione alla frequenza (t=q)
    // i tagli sopra i 400 Hz si sovrapponevano e cancellavano la voce (fino a -69 dB tra 175 e 1500 Hz)
    const tagli = Array.from({ length: 24 }, (_, i) => `equalizer=f=${50 * (i + 1)}:t=h:w=4:g=-30`);
    return [...tagli, 'highpass=f=120', 'lowpass=f=3600', 'afftdn=nf=-40:nr=10'].join(',');
  }

  configureAccessory(accessory) {
    this.cached.set(accessory.UUID, accessory);
  }

  // Il token nelle impostazioni (login dall'interfaccia di Homebridge) vale quando e' nuovo;
  // poi Ring lo rinnova e quello aggiornato sta nel file
  leggiToken() {
    const cfg = (this.config.refreshToken || '').trim();
    if (cfg) {
      const visto = path.join(this.dir, 'token-config');
      const impronta = createHash('sha256').update(cfg).digest('hex');
      let prima = '';
      try { prima = fs.readFileSync(visto, 'utf8').trim(); } catch { /* primo avvio */ }
      if (impronta !== prima) {
        this.salvaToken(cfg);
        fs.writeFileSync(visto, impronta + '\n', { mode: 0o600 });
        return cfg;
      }
    }
    try {
      const t = fs.readFileSync(this.tokenFile, 'utf8').trim();
      if (t) return t;
    } catch { /* manca */ }
    return cfg || null;
  }

  salvaToken(token) {
    const tmp = this.tokenFile + '.tmp';
    fs.writeFileSync(tmp, token + '\n', { mode: 0o600 });
    fs.renameSync(tmp, this.tokenFile);
    fs.chmodSync(this.tokenFile, 0o600);
  }

  async avvia() {
    let token = this.leggiToken();
    if (!token) {
      this.log.warn('Manca il login a Ring - Ring login missing: fai il login dalle impostazioni del plugin o con "ring-intercom-login" (vedi README). Controllo il file del token ogni 20 s.');
      while (!token) { await sleep(20000); token = this.leggiToken(); }
      this.log.info('Token trovato, mi collego a Ring.');
    }

    useLogger({
      logInfo: (...m) => this.log.debug('[ring]', ...m),
      logError: (m) => this.log.warn('[ring]', m?.message || m),
    });
    if (this.config.debug) enableDebug();
    // ring-client-api imposta il suo gestore degli errori sul logger di push-receiver che ha caricato:
    // se e' quello della 4.4.0 di questo plugin, le notifiche di Ring si possono decifrare
    const lp = loggerPush.default || loggerPush;
    if (String(lp.error).includes('ECONNRESET')) this.log.info('Notifiche Ring: push-receiver 4.4.0 attivo.');
    else this.log.warn('Notifiche Ring: push-receiver 4.4.0 NON in uso - push notifications may not work (dgreif/ring#1877).');

    this.ffmpeg = this.trovaFfmpeg();
    if (this.ffmpeg) setFfmpegPath(this.ffmpeg);
    else this.log.warn('ffmpeg non trovato - ffmpeg not found: install ffmpeg (with libx264 and libopus) or set ffmpegPath. '
      + "Senza ffmpeg l'analisi usa solo il flusso video e la visione dal vivo non funziona.");

    // con "logFfmpeg": ogni ffmpeg scrive il suo registro in ring-intercom/ffmpeg/ (per le diagnosi)
    if (this.config.logFfmpeg) {
      const dirLog = path.join(this.dir, 'ffmpeg');
      fs.mkdirSync(dirLog, { recursive: true });
      for (const f of fs.readdirSync(dirLog).sort().slice(0, -20)) { try { fs.unlinkSync(path.join(dirLog, f)); } catch { /* niente */ } }
      process.env.FFREPORT = `file=${dirLog}/%t-%p.log:level=32`;
      this.log.info(`Registri di ffmpeg in ${dirLog}`);
    }

    // prima l'accesso con il solo client REST: Ring rinnova il token a ogni accesso, quindi si salva subito
    const accesso = new RingRestClient({ refreshToken: token, controlCenterDisplayName: 'Homebridge Ring Intercom Filter' });
    for (;;) {
      try { token = (await accesso.getCurrentAuth()).refresh_token; break; } catch (e) {
        // server di Ring in errore ma login ancora valido (ring-client-api 15): si riprova, senza chiedere un nuovo login
        if (!/has been kept/i.test(e?.message || '')) throw e;
        this.log.warn(`${e.message} Riprovo tra 60 s.`);
        await sleep(60000);
      }
    }
    accesso.clearTimeouts();
    this.salvaToken(token);
    await caricaVideo();
    this.ring = new RingApi({
      refreshToken: token,
      controlCenterDisplayName: 'Homebridge Ring Intercom Filter',
      cameraStatusPollingSeconds: 600,
      ffmpegPath: this.ffmpeg || undefined,
    });
    this.ultimoTokenNotifiche = this.tokenNotifiche(token);
    this.ring.onRefreshTokenUpdated.subscribe(({ newRefreshToken }) => {
      const nuovo = this.tokenNotifiche(newRefreshToken);
      if (nuovo && nuovo !== this.ultimoTokenNotifiche) {
        if (this.ultimoTokenNotifiche !== undefined && this.intercom) this.iscrivi(this.intercom, 'nuovo token delle notifiche', 5000);
        this.ultimoTokenNotifiche = nuovo;
      }
      try { this.salvaToken(newRefreshToken); this.log.debug('Token Ring aggiornato.'); } catch (e) { this.log.error('Token non salvato:', e.message); }
    });

    const locations = await this.ring.getLocations();
    const intercoms = locations.flatMap((l) => l.intercoms);
    const wanted = (this.config.intercomName || '').trim().toLowerCase();
    const ic = intercoms.find((i) => !wanted || i.name.toLowerCase() === wanted) || intercoms[0];
    if (!ic) {
      this.log.error('Nessun Ring Intercom trovato nell\'account. Dispositivi trovati: ' + intercoms.length);
      return;
    }
    this.intercom = ic;
    this.log.info(`Collegato a "${ic.name}" (${ic.deviceType}, id ${ic.id}), batteria ${ic.batteryLevel ?? '?'}%. Filtro chiamate vicini: ${this.stato.filtroAttivo ? 'ACCESO' : 'spento'}.`);

    this.creaAccessori(ic);

    // Notifiche grezze di Ring, per studiare le differenze tra le chiamate.
    const originale = ic.processPushNotification.bind(ic);
    ic.processPushNotification = (n) => {
      try { this.salvaNotifica(n); } catch { /* niente */ }
      return originale(n);
    };
    ic.onDing.subscribe(() => { this.gestisciChiamata().catch((e) => this.log.error('Errore nella chiamata:', e?.message || e)); });
    ic.onUnlocked.subscribe(() => this.log.info('Portone aperto (dall\'app Ring o da Casa).'));
    ic.onBatteryLevel.subscribe((b) => this.aggiornaBatteria(b));

    // Iscrizione alle chiamate (dgreif/ring#1824): ring-client-api la fa una volta sola e solo se
    // Ring dice "subscribed: false", e puo' farla prima che il token delle notifiche sia registrato
    // (PATCH clients_api/device): Ring la lega al token vecchio e non manda piu' nulla.
    // Qui si rifa' dopo la registrazione, a ogni cambio di token delle notifiche e ogni 6 ore.
    this.log.debug(`Iscrizione alle chiamate secondo Ring: ${ic.initialData?.subscribed}`);
    this.iscrivi(ic, 'avvio', 10000);

    // Prova senza Ring: se compare il file "prova-chiamata" nella cartella del plugin,
    // il plugin si comporta come se fosse arrivata una chiamata (analisi del video, campanello)
    const prova = path.join(this.dir, 'prova-chiamata');
    setInterval(() => {
      if (!fs.existsSync(prova)) return;
      try { fs.unlinkSync(prova); } catch { /* niente */ }
      this.log.info('Chiamata di prova (file prova-chiamata).');
      this.gestisciChiamata()
        .catch((e) => this.log.error('Errore nella chiamata di prova:', e?.message || e));
    }, 2000).unref?.();
    setInterval(() => this.iscrivi(ic, 'controllo periodico', 0), 6 * 3600 * 1000).unref?.();
  }

  iscrivi(ic, motivo, ritardo) {
    clearTimeout(this.timerIscrizione);
    this.timerIscrizione = setTimeout(() => {
      ic.subscribeToDingEvents()
        .then(() => this.log.info(`Notifiche delle chiamate: iscrizione confermata da Ring (${motivo}).`))
        .catch((e) => this.log.warn('Notifiche delle chiamate: iscrizione non riuscita -', e?.message || e));
    }, ritardo);
  }

  // token FCM contenuto nel token di Ring (credenziali delle notifiche), senza mostrarlo
  tokenNotifiche(token) {
    try { return JSON.parse(Buffer.from(token, 'base64').toString()).pnc?.fcm?.token || null; } catch { return null; }
  }

  // ---------------------------------------------------------------- accessori
  accessorio(nome, chiave, keep, categoria) {
    const uuid = this.hap.uuid.generate(`${PLUGIN_NAME}:${this.intercom.id}:${chiave}`);
    keep.add(uuid);
    let acc = this.cached.get(uuid);
    if (!acc) {
      acc = new this.api.platformAccessory(nome, uuid, categoria);
      this.nuovi.push(acc);
      this.cached.set(uuid, acc);
    }
    if (acc.displayName !== nome) acc.updateDisplayName?.(nome);   // nome cambiato in una nuova versione
    const info = acc.getService(this.hap.Service.AccessoryInformation);
    info.setCharacteristic(this.hap.Characteristic.Name, nome)
      .setCharacteristic(this.hap.Characteristic.Manufacturer, 'Ring')
      .setCharacteristic(this.hap.Characteristic.Model, String(this.intercom.deviceType))
      .setCharacteristic(this.hap.Characteristic.SerialNumber, `${this.intercom.id}-${chiave}`);
    return acc;
  }

  servizio(acc, tipo, nome, sottotipo) {
    const s = acc.getServiceById(tipo, sottotipo) || acc.addService(tipo, nome, sottotipo);
    s.setCharacteristic(this.hap.Characteristic.Name, nome);
    const CN = this.hap.Characteristic.ConfiguredName;
    if (CN) {
      try {
        if (!s.testCharacteristic(CN)) s.addOptionalCharacteristic(CN);
        s.setCharacteristic(CN, nome);
      } catch { /* vecchie versioni */ }
    }
    return s;
  }

  creaAccessori(ic) {
    const { Service, Characteristic } = this.hap;
    const keep = new Set();
    this.nuovi = [];

    // Citofono: videocitofono (telecamera + campanello), serratura del portone, batteria
    const cit = this.accessorio('Citofono', 'videocitofono', keep, this.hap.Categories.VIDEO_DOORBELL);
    this.telecamera = new Telecamera(this);
    cit.configureController(this.telecamera.controller);

    // Portone in un accessorio a parte: dentro il videocitofono Casa non mandava i comandi
    const vecchiaSerratura = cit.getServiceById(Service.LockMechanism, 'portone');
    if (vecchiaSerratura) cit.removeService(vecchiaSerratura);
    const por = this.accessorio('Portone', 'portone', keep, this.hap.Categories.DOOR_LOCK);
    this.serratura = this.servizio(por, Service.LockMechanism, 'Portone', 'portone');
    const S = Characteristic.LockCurrentState, T = Characteristic.LockTargetState;
    this.serratura.updateCharacteristic(S, S.SECURED).updateCharacteristic(T, T.SECURED);
    // Casa aspetta l'esito: se Ring non risponde entro SCADENZA_APERTURA_MS il comando e' annullato e Casa mostra l'errore
    this.serratura.getCharacteristic(T).onSet(async (v) => {
      this.log.info(`Comando Portone da Casa: ${v === T.UNSECURED ? 'apri' : 'chiudi'}.`);
      if (v !== T.UNSECURED) {
        this.apertura?.annulla('annullata da Casa');
        this.serratura.updateCharacteristic(S, S.SECURED);
        return;
      }
      if (Date.now() - (this.ultimoSblocco || 0) < 5000) {
        this.log.debug('Portone: comando ripetuto da Casa, ignorato.');
        return;
      }
      // Casa manda spesso lo stesso comando piu' volte insieme: tutti aspettano la stessa apertura
      if (!this.apertura) this.apriPortone();
      if (!await this.apertura.esito) {
        throw new this.hap.HapStatusError(this.hap.HAPStatus.SERVICE_COMMUNICATION_FAILURE);
      }
    });

    this.batteria = this.servizio(cit, Service.Battery, 'Batteria', 'batteria');
    this.aggiornaBatteria(ic.batteryLevel);

    // Interruttore del filtro
    const fil = this.accessorio('Filtro chiamate vicini', 'filtro', keep);
    this.interruttore = this.servizio(fil, Service.Switch, 'Filtro chiamate vicini', 'filtro');
    this.interruttore.updateCharacteristic(Characteristic.On, !!this.stato.filtroAttivo);
    this.interruttore.getCharacteristic(Characteristic.On).onSet((v) => {
      this.stato.filtroAttivo = !!v;
      writeJson(this.statoFile, this.stato);
      this.log.info(`Filtro chiamate vicini ${v ? 'ACCESO' : 'spento'}.`);
    });

    // Interruttori per migliorare immagine e audio (parametri fissi, dalle impostazioni)
    const interruttore = (nome, chiave, campo) => {
      const acc = this.accessorio(nome, chiave, keep);
      const sw = this.servizio(acc, Service.Switch, nome, chiave);
      sw.updateCharacteristic(Characteristic.On, !!this.stato[campo]);
      sw.getCharacteristic(Characteristic.On).onSet((v) => {
        this.stato[campo] = !!v;
        writeJson(this.statoFile, this.stato);
        this.log.info(`${nome}: ${v ? 'ON' : 'OFF'} (vale dalla prossima chiamata o visione dal vivo).`);
        if (campo === 'registra') this.mostraUltime(!!v);
      });
    };
    // chiavi nuove dalla 0.4.3: Casa tiene i nomi gia' salvati, con accessori nuovi prende quelli giusti
    interruttore('Correzione immagine', 'correzione-immagine', 'miglioraVideo');
    interruttore('Filtro audio', 'filtro-audio', 'miglioraAudio');
    interruttore('Registrazione chiamate', 'registrazione-chiamate', 'registra');

    interruttore('Allarme critico', 'allarme-critico', 'allarme');
    interruttore('Ripetizione campanello', 'ripetizione-campanello', 'ripeti');

    // Sensore di allagamento usato come allarme: Casa manda per questi sensori una notifica
    // critica, che suona anche con il telefono in silenzioso o in Full immersion
    const all = this.accessorio('Chiamata citofono', 'allarme-chiamata', keep);
    this.sensoreAllarme = this.servizio(all, Service.LeakSensor, 'Chiamata citofono', 'allarme-chiamata');
    this.sensoreAllarme.updateCharacteristic(Characteristic.LeakDetected, Characteristic.LeakDetected.LEAK_NOT_DETECTED);

    // Telecamera "Ultime chiamate": c'e' solo con "Registrazione chiamate" acceso
    if (this.stato.registra) this.preparaUltime(this.accessorio('Ultime chiamate', 'ultime-chiamate', keep, this.hap.Categories.IP_CAMERA));

    // Sensore per le chiamate senza video
    const sen = this.accessorio('Chiamata altri appartamenti', 'vicini', keep);
    this.sensore = this.servizio(sen, Service.MotionSensor, 'Chiamata altri appartamenti', 'vicini');
    this.sensore.updateCharacteristic(Characteristic.MotionDetected, false);

    // Registra i nuovi solo ora, con tutti i servizi gia' presenti
    if (this.nuovi.length) this.api.registerPlatformAccessories(PLUGIN_NAME, PLATFORM_NAME, this.nuovi);

    // Toglie gli accessori vecchi non piu' usati
    const vecchi = [...this.cached.values()].filter((a) => !keep.has(a.UUID));
    if (vecchi.length) {
      this.api.unregisterPlatformAccessories(PLUGIN_NAME, PLATFORM_NAME, vecchi);
      vecchi.forEach((a) => this.cached.delete(a.UUID));
    }
  }

  // Telecamera "Ultime chiamate": riproduce in sequenza le registrazioni salvate
  preparaUltime(acc) {
    this.riproduzione = new Riproduzione(this);
    acc.configureController(this.riproduzione.controller);
    this.accUltime = acc;
  }

  // Fa comparire o sparire la telecamera "Ultime chiamate" insieme all'interruttore "Registrazione chiamate"
  mostraUltime(attiva) {
    try {
      if (attiva && !this.accUltime) {
        this.nuovi = [];
        const acc = this.accessorio('Ultime chiamate', 'ultime-chiamate', new Set(), this.hap.Categories.IP_CAMERA);
        this.preparaUltime(acc);
        if (this.nuovi.length) this.api.registerPlatformAccessories(PLUGIN_NAME, PLATFORM_NAME, this.nuovi);
        this.log.info('Telecamera "Ultime chiamate" aggiunta.');
      } else if (!attiva && this.accUltime) {
        this.riproduzione?.chiudiTutto();
        this.api.unregisterPlatformAccessories(PLUGIN_NAME, PLATFORM_NAME, [this.accUltime]);
        this.cached.delete(this.accUltime.UUID);
        this.accUltime = null;
        this.riproduzione = null;
        this.log.info('Telecamera "Ultime chiamate" tolta (le registrazioni restano salvate).');
      }
    } catch (e) {
      this.log.warn('Telecamera "Ultime chiamate":', e?.message || e);
    }
  }

  // Comando di apertura con scadenza. RingIntercom.unlock() non accetta opzioni e senza rete riprova ogni 5 s
  // senza fine: il portone si aprirebbe da solo al ritorno di internet. allowNoResponse toglie i tentativi sul
  // comando, il segnale lo annulla anche se la libreria e' ferma prima (rinnovo dell'accesso) o riprova dopo (504, 404).
  comandoApri(signal) {
    const richiesta = this.intercom.restClient.request({
      method: 'PUT',
      url: commandsApi(`devices/${this.intercom.id}/device_rpc`),
      json: {
        command_name: 'device_rpc',
        request: { jsonrpc: '2.0', method: 'unlock_door', params: { door_id: 0, user_id: 0 } },
      },
      allowNoResponse: true,
      signal,
    });
    richiesta.catch(() => { /* esito gestito sotto, anche se arriva dopo la scadenza */ });
    return Promise.race([richiesta, new Promise((_, no) => {
      signal.addEventListener('abort', () => no(signal.reason), { once: true });
    })]);
  }

  // Avvia l'apertura; this.apertura.esito diventa true solo se Ring ha accettato il comando
  apriPortone() {
    const stop = new AbortController();
    const annulla = (motivo) => stop.abort(new Error(motivo));
    const scadenza = setTimeout(() => annulla(`nessuna risposta da Ring entro ${SCADENZA_APERTURA_MS / 1000} s, comando annullato`),
      SCADENZA_APERTURA_MS);
    const apertura = { annulla };
    this.apertura = apertura;
    apertura.esito = this.eseguiApertura(stop.signal).finally(() => {
      clearTimeout(scadenza);
      if (this.apertura === apertura) this.apertura = null;
    });
    return apertura.esito;
  }

  async eseguiApertura(signal) {
    this.fermaAllerta('portone aperto');
    const inizio = Date.now();
    let riuscita = false;
    const { Characteristic } = this.hap;
    const S = Characteristic.LockCurrentState, T = Characteristic.LockTargetState;
    try {
      const r = await this.comandoApri(signal);
      if (r?.error) {
        this.log.warn(`Portone: Ring ha rifiutato l'apertura (${r.error.data || r.error.message || r.error.code}).`);
      } else {
        this.log.info(`Portone aperto: comando accettato da Ring in ${((Date.now() - inizio) / 1000).toFixed(1)} s.`);
        riuscita = true;
        this.ultimoSblocco = Date.now();
        this.serratura.updateCharacteristic(S, S.UNSECURED);
      }
    } catch (e) {
      this.log.error('Apertura non riuscita:', e?.message || e);
    }
    // Torna chiuso; dopo un errore toglie anche "Nessuna risposta" da Casa
    setTimeout(() => {
      if (this.apertura) return; // nuova apertura in corso: ci pensa lei
      this.serratura.updateCharacteristic(T, T.SECURED).updateCharacteristic(S, S.SECURED);
    }, 5000);
    return riuscita;
  }

  aggiornaBatteria(livello) {
    if (!this.batteria || livello === undefined || livello === null) return;
    const { Characteristic } = this.hap;
    const l = Math.round(clamp(livello, 0, 100, 0));
    this.batteria.updateCharacteristic(Characteristic.BatteryLevel, l)
      .updateCharacteristic(Characteristic.StatusLowBattery, l < 20
        ? Characteristic.StatusLowBattery.BATTERY_LEVEL_LOW
        : Characteristic.StatusLowBattery.BATTERY_LEVEL_NORMAL);
  }

  suona() {
    this.telecamera.suona();
  }

  // Allarme critico (sensore di allagamento) e campanello ripetuto: seguono sempre il campanello
  // (decide il filtro: spento = tutte le chiamate, acceso = solo quelle con video), finche' non si apre
  // la visione dal vivo o il portone, al massimo per secondiAllerta
  allerta() {
    const { Characteristic } = this.hap;
    if (!this.stato.allarme && !this.stato.ripeti) return;
    this.fermaAllerta();
    this.allertaAttiva = true;
    const parti = [];
    if (this.stato.allarme && this.sensoreAllarme) {
      this.sensoreAllarme.updateCharacteristic(Characteristic.LeakDetected, Characteristic.LeakDetected.LEAK_DETECTED);
      parti.push('allarme critico');
    }
    if (this.stato.ripeti) {
      this.timerRipeti = setInterval(() => this.suona(), this.opz.intervalloRipetizione * 1000);
      parti.push(`campanello ogni ${this.opz.intervalloRipetizione} s`);
    }
    this.timerAllerta = setTimeout(() => this.fermaAllerta('tempo scaduto'), this.opz.secondiAllerta * 1000);
    this.log.info(`Allerta: ${parti.join(' e ')} (per ${this.opz.secondiAllerta} s o fino alla risposta).`);
  }

  fermaAllerta(motivo) {
    const { Characteristic } = this.hap;
    clearInterval(this.timerRipeti);
    clearTimeout(this.timerAllerta);
    this.sensoreAllarme?.updateCharacteristic(Characteristic.LeakDetected, Characteristic.LeakDetected.LEAK_NOT_DETECTED);
    if (this.allertaAttiva && motivo) this.log.info(`Allerta finita: ${motivo}.`);
    this.allertaAttiva = false;
  }

  segnalaVicini() {
    const { Characteristic } = this.hap;
    this.sensore.updateCharacteristic(Characteristic.MotionDetected, true);
    clearTimeout(this.timerSensore);
    this.timerSensore = setTimeout(() => {
      this.sensore.updateCharacteristic(Characteristic.MotionDetected, false);
    }, this.opz.secondiSensore * 1000);
  }

  // ---------------------------------------------------------------- chiamate
  async gestisciChiamata() {
    const ora = Date.now();
    if (this.analisiInCorso || ora - this.ultimaChiamata < 8000) {
      this.log.debug('Notifica di chiamata doppia: ignorata.');
      return;
    }
    this.ultimaChiamata = ora;
    this.analisiInCorso = true;
    const filtro = !!this.stato.filtroAttivo;
    const id = timestamp();
    let suonato = false;
    try {
      // l'analisi parte subito: l'istantanea della notifica aspetta il suo fotogramma
      this.analisiPromise = this.analizzaVideo(id);
      if (!filtro) { this.suona(); this.allerta(); suonato = true; }
      this.log.info(`Chiamata ricevuta${filtro ? ': controllo il video...' : ' (filtro spento: campanello suonato, controllo il video per prova).'}`);

      let misure;
      try {
        misure = await this.analisiPromise;
      } catch (e) {
        misure = { errore: e?.message || String(e), pacchetti: 0, kbps: null, stats: null };
      }
      const video = decidi(misure, { contrasto: this.opz.sogliaContrasto, kbps: this.opz.sogliaKbps });

      if (filtro) {
        if (video === false) this.segnalaVicini();
        else { this.suona(); this.allerta(); suonato = true; }
      } else if (video === false) {
        this.segnalaVicini();
      }

      const esito = video === true ? 'con video' : video === false ? 'SENZA video' : 'non verificata';
      const dettagli = [
        misure.stats ? `contrasto ${misure.stats.contrasto}, luminanza ${misure.stats.luminanza}, ${misure.stats.fotogrammi} fotogrammi` : 'nessun fotogramma',
        `${misure.pacchetti} pacchetti video, ${misure.kbps ?? '-'} kbit/s`,
        misure.errore ? `errore: ${misure.errore}` : null,
      ].filter(Boolean).join('; ');
      const azione = suonato ? 'campanello suonato' : 'filtrata (altro appartamento)';
      this.log.info(`Chiamata ${esito} -> ${azione} [${dettagli}] in ${((Date.now() - ora) / 1000).toFixed(1)} s`);

      this.registra({
        id, ora: oraLocale(new Date(ora)), filtroAttivo: filtro, esito, azione,
        contrasto: misure.stats?.contrasto ?? null, luminanza: misure.stats?.luminanza ?? null,
        fotogrammi: misure.stats?.fotogrammi ?? 0, pacchetti: misure.pacchetti, kbps: misure.kbps,
        primoPacchettoDopoMs: misure.primoDopoMs ?? null, durataMs: Date.now() - ora,
        foto: misure.foto || null, errore: misure.errore || null,
      });
    } finally {
      this.analisiInCorso = false;
    }
  }

  // Visione dal vivo dell'Intercom (stessa via dell'app Ring)
  async nuovaSessione() {
    const ic = this.intercom;
    const finta = { id: ic.id, name: ic.name, isRingEdgeEnabled: false };
    const { ticket } = await this.ring.restClient.request({
      method: 'POST',
      url: appApi('clap/ticket/request/signalsocket'),
    });
    return new StreamingSession(finta, new WebrtcConnection(ticket, finta, {}));
  }

  // Chiude in anticipo l'analisi se Casa chiede la visione dal vivo
  async fermaAnalisi() {
    if (!this.sessioneAnalisi) return;
    this.interrompiAnalisi = true;
    for (let i = 0; i < 15 && this.sessioneAnalisi; i++) await sleep(200);
  }

  // Fotogramma per la notifica e la miniatura di Casa: aspetta l'analisi in corso
  async fotoPerIstantanea() {
    if (this.analisiInCorso && this.analisiPromise) {
      // Casa vuole la risposta entro circa 5 s: se l'analisi non e' finita si usa il fotogramma
      // che ffmpeg sta gia' scrivendo per questa chiamata (aggiornato man mano)
      await Promise.race([this.analisiPromise.catch(() => null), sleep(4000)]);
      if (this.analisiInCorso && this.jpgInCorso && fs.existsSync(this.jpgInCorso)) return this.jpgInCorso;
    }
    const files = fs.readdirSync(this.fotoDir).filter((f) => f.endsWith('.jpg')).sort();
    return files.length ? path.join(this.fotoDir, files[files.length - 1]) : null;
  }

  async analizzaVideo(id) {
    const inizio = Date.now();
    if (this.sessioneAnalisi) await this.fermaAnalisi();   // registrazione precedente ancora aperta
    this.interrompiAnalisi = false;
    const sess = await this.nuovaSessione();
    this.sessioneAnalisi = sess;
    const m = { pacchetti: 0, byte: 0, primo: null, stats: null, kbps: null, testoStats: '' };
    sess.onVideoRtp.subscribe((rtp) => {
      m.pacchetti++;
      m.byte += rtp.payload?.length || 0;
      if (!m.primo) m.primo = Date.now();
    });
    let finito = false;
    sess.onCallEnded.subscribe(() => { finito = true; });

    const tmpDir = path.join(this.dir, 'tmp');
    fs.mkdirSync(tmpDir, { recursive: true });
    const jpg = path.join(tmpDir, `${id}.jpg`);
    this.jpgInCorso = jpg;
    let analisi = null;
    if (this.ffmpeg) {
      const fps = 2;
      const nFotogrammi = this.opz.secondiAnalisi * fps + 2;
      // direct=1: ogni misura esce subito, serve alla decisione anticipata
      // le misure escono su stdout (un file restava vuoto se ffmpeg veniva chiuso prima di scriverlo)
      const vf = [`fps=${fps}`, 'signalstats', 'metadata=mode=print:direct=1:file=pipe\\\\:1', this.filtroImmagine].filter(Boolean).join(',');
      analisi = ffmpegIndipendente(sess, {
        ffmpeg: this.ffmpeg,
        log: this.log,
        stdout: (d) => { m.testoStats += d.toString(); },
        uscita: ['-an', '-vf', vf, '-q:v', '4', '-frames:v', String(nFotogrammi), '-update', '1', '-y', jpg],
      }).catch((e) => { this.log.debug('ffmpeg:', e?.message || e); return null; });
    }
    // con "Registrazione chiamate": video e audio originali in un file a parte (secondo ffmpeg)
    const grezzo = this.stato.registra && this.ffmpeg ? path.join(tmpDir, `${id}-chiamata.ts`) : null;
    if (grezzo) {
      ffmpegIndipendente(sess, {
        ffmpeg: this.ffmpeg,
        log: this.log,
        uscita: ['-c:a', 'aac', '-b:a', '96k', '-c:v', 'copy', '-t', String(this.opz.durataRegistrazione), '-f', 'mpegts', '-y', grezzo],
      }).catch((e) => this.log.debug('ffmpeg registrazione:', e?.message || e));
    }

    // aspetta il video per qualche secondo, al massimo timeoutSecondi in tutto
    const limite = inizio + this.opz.timeoutSecondi * 1000;
    while (!finito && !this.interrompiAnalisi && Date.now() < limite) {
      const passati = m.primo ? Date.now() - m.primo : 0;
      if (passati >= this.opz.secondiAnalisi * 1000 + 1000) break;
      if (passati >= 1200 && videoCerto({ pacchetti: m.pacchetti, kbps: (m.byte * 8) / passati, stats: parseSignalStats(m.testoStats) },
        { contrasto: this.opz.sogliaContrasto, kbps: this.opz.sogliaKbps })) break;
      await sleep(200);
    }
    const fine = Date.now();
    if (m.primo) {
      const secondi = Math.max(0.5, (fine - m.primo) / 1000);
      m.kbps = Math.round((m.byte * 8) / secondi / 1000);
    }
    const conVideo = m.kbps !== null && m.kbps >= this.opz.sogliaKbps;
    if (grezzo && conVideo && !finito && !this.interrompiAnalisi) {
      // la registrazione continua in sottofondo: la decisione sul campanello non aspetta
      this.continuaRegistrazione(sess, () => finito, m.primo, grezzo, id).catch((e) => this.log.warn('Registrazione:', e?.message || e));
      await sleep(300);
    } else {
      try { sess.stop(); } catch { /* gia' chiusa */ }
      await sleep(500);
      this.sessioneAnalisi = null;
      if (grezzo) {
        if (conVideo) this.finalizzaRegistrazione(grezzo, id, 'Chiamata').catch((e) => this.log.warn('Registrazione:', e?.message || e));
        else this.togli(grezzo);
      }
    }
    if (this.interrompiAnalisi) this.log.info('Analisi interrotta: visione dal vivo aperta da Casa.');

    // la sessione puo' restare aperta per la registrazione: l'analisi va chiusa prima di spostare il fotogramma
    if (analisi) await Promise.race([analisi.then((a) => a?.ferma()), sleep(2500)]);
    m.stats = parseSignalStats(m.testoStats);
    let foto = null;
    if (fs.existsSync(jpg)) {
      foto = path.join(this.fotoDir, `${id}.jpg`);
      fs.renameSync(jpg, foto);
      this.puliziaFoto();
    }
    return {
      pacchetti: m.pacchetti, kbps: m.kbps, stats: m.stats, foto,
      primoDopoMs: m.primo ? m.primo - inizio : null,
      errore: m.pacchetti === 0 ? 'nessun video ricevuto da Ring' : null,
    };
  }

  async continuaRegistrazione(sess, terminata, primo, grezzo, id) {
    const limite = primo + this.opz.durataRegistrazione * 1000 + 1000;
    while (!terminata() && !this.interrompiAnalisi && Date.now() < limite) await sleep(250);
    try { sess.stop(); } catch { /* gia' chiusa */ }
    // liberata subito: chi apre la visione dal vivo non aspetta il salvataggio
    if (this.sessioneAnalisi === sess) this.sessioneAnalisi = null;
    await sleep(800);
    await this.finalizzaRegistrazione(grezzo, id, 'Chiamata');
  }

  togli(file) {
    try { fs.unlinkSync(file); } catch { /* niente */ }
  }

  // Dal file grezzo (.ts) alla registrazione finale: scarta il video nero, applica le correzioni,
  // scrive tipo, data e ora nell'immagine, tiene le ultime N
  async finalizzaRegistrazione(grezzo, id, tipo) {
    if (!fs.existsSync(grezzo) || fs.statSync(grezzo).size < 50000) { this.togli(grezzo); return; }
    const { ff, font } = await this.ffmpegScritte();
    try {
      const { stdout } = await esegui(ff, ['-hide_banner', '-loglevel', 'error', '-ss', '1', '-i', grezzo, '-frames:v', '3',
        '-vf', 'signalstats,metadata=mode=print:file=-', '-f', 'null', '-'], { timeout: 30000, maxBuffer: 1 << 20 });
      const st = parseSignalStats(stdout);
      if (st && st.contrasto < this.opz.sogliaContrasto) {
        this.log.info(`${tipo} non salvata: video nero (contrasto ${st.contrasto}).`);
        this.togli(grezzo);
        return;
      }
    } catch { /* se non si misura, si salva comunque */ }
    const d = new Date(Number(id.slice(0, 4)), Number(id.slice(4, 6)) - 1, Number(id.slice(6, 8)),
      Number(id.slice(9, 11)), Number(id.slice(11, 13)), Number(id.slice(13, 15)));
    const p2 = (n) => String(n).padStart(2, '0');
    const testo = `${tipo} ${p2(d.getDate())}-${p2(d.getMonth() + 1)}-${d.getFullYear()} ${p2(d.getHours())}.${p2(d.getMinutes())}.${p2(d.getSeconds())}`;
    const scritta = font
      ? `drawtext=fontfile=${font.replace(/\\/g, '/').replace(/:/g, '\\\\:')}:text=${testo.replace(/ /g, '\\ ')}:x=12:y=12:fontsize=26:fontcolor=white:box=1:boxcolor=black@0.55:boxborderw=6`
      : null;
    const vf = [this.filtroImmagine, scritta, 'format=yuv420p'].filter(Boolean).join(',');
    const finale = path.join(this.regDir, `${id}-${tipo.toLowerCase()}.ts`);
    await esegui(ff, ['-hide_banner', '-loglevel', 'error', '-i', grezzo, '-map', '0:v:0', '-map', '0:a:0?',
      '-vf', vf, '-c:v', 'libx264', '-preset', 'veryfast', '-profile:v', 'baseline', '-level:v', '3.1',
      '-r', '25', '-g', '50', '-b:v', '1200k',
      ...(this.filtroSuono ? ['-af', this.filtroSuono] : []),
      '-c:a', 'aac', '-b:a', '64k', '-ar', '48000', '-ac', '1', '-f', 'mpegts', '-y', finale], { timeout: 180000 });
    await esegui(ff, ['-hide_banner', '-loglevel', 'error', '-ss', '1', '-i', finale, '-frames:v', '1', '-q:v', '4',
      '-y', finale.replace(/\.ts$/, '.jpg')], { timeout: 30000 }).catch(() => {});
    this.togli(grezzo);
    const tutte = this.registrazioni();
    for (const f of tutte.slice(this.opz.registrazioniDaTenere)) {
      this.togli(f);
      this.togli(f.replace(/\.ts$/, '.jpg'));
    }
    this.log.info(`${tipo} registrata (${path.basename(finale)}); in archivio ${Math.min(tutte.length, this.opz.registrazioniDaTenere)}.`);
  }

  // ffmpeg da usare: quello delle impostazioni, poi ffmpeg-for-homebridge, poi quello di sistema.
  // ffmpeg-for-homebridge scarica il programma con uno script di installazione: se npm non lo
  // esegue (npm 11 con gli script bloccati) il file manca, e si ripiega su quello di sistema.
  trovaFfmpeg() {
    const candidati = [this.config.ffmpegPath, defaultFfmpegPath, '/usr/local/bin/ffmpeg', '/opt/homebrew/bin/ffmpeg', '/usr/bin/ffmpeg']
      .filter((f, i, a) => f && a.indexOf(f) === i);
    for (const f of candidati) {
      try {
        if (f.includes('/') && !fs.existsSync(f)) continue;
        const encoder = execFileSync(f, ['-hide_banner', '-encoders'], { timeout: 10000, maxBuffer: 4 << 20, stdio: ['ignore', 'pipe', 'ignore'] }).toString();
        const mancano = ['libx264', 'libopus'].filter((e) => !encoder.includes(e));
        if (mancano.length) { this.log.warn(`ffmpeg ${f} senza ${mancano.join(' e ')}: provo il prossimo.`); continue; }
        if (f !== candidati[0] && candidati[0] === this.config.ffmpegPath) this.log.warn(`ffmpegPath ${candidati[0]} non utilizzabile.`);
        if (f !== defaultFfmpegPath && !this.config.ffmpegPath) this.log.warn(`ffmpeg-for-homebridge non disponibile: uso ${f}.`);
        this.log.info(`ffmpeg: ${f}`);
        return f;
      } catch { /* non parte: il prossimo */ }
    }
    return null;
  }

  // Cerca una volta un ffmpeg con drawtext e un font; senza, le registrazioni restano senza scritta
  ffmpegScritte() {
    if (!this._scritte) {
      this._scritte = (async () => {
        const font = FONT.find((f) => fs.existsSync(f));
        const candidati = [this.config.ffmpegTextPath, ...FFMPEG_TESTO, this.ffmpeg].filter(Boolean);
        for (const ff of candidati) {
          if (!fs.existsSync(ff)) continue;
          try {
            const { stdout } = await esegui(ff, ['-hide_banner', '-filters'], { timeout: 15000, maxBuffer: 4 << 20 });
            if (/\sdrawtext\s/.test(stdout) && font) {
              this.log.debug(`Registrazioni: data e ora con ${ff}`);
              return { ff, font };
            }
          } catch { /* prova il prossimo */ }
        }
        this.log.info('Registrazioni senza data e ora: nessun ffmpeg con drawtext o nessun font trovato.');
        return { ff: this.ffmpeg, font: null };
      })();
    }
    return this._scritte;
  }

  // registrazioni salvate, dalla piu' recente
  registrazioni() {
    return fs.readdirSync(this.regDir).filter((f) => f.endsWith('.ts')).sort().reverse()
      .map((f) => path.join(this.regDir, f));
  }

  puliziaFoto() {
    const keep = this.opz.fotoDaTenere;
    const files = fs.readdirSync(this.fotoDir).filter((f) => f.endsWith('.jpg')).sort();
    for (const f of files.slice(0, Math.max(0, files.length - keep))) {
      try { fs.unlinkSync(path.join(this.fotoDir, f)); } catch { /* niente */ }
    }
  }

  registra(voce) {
    const elenco = readJson(this.chiamateFile, []);
    elenco.push(voce);
    writeJson(this.chiamateFile, elenco.slice(-100));
  }

  salvaNotifica(n) {
    const elenco = readJson(this.notificheFile, []);
    elenco.push({ ora: oraLocale(), notifica: n });
    writeJson(this.notificheFile, elenco.slice(-50));
  }
}

export default (api) => {
  api.registerPlatform(PLUGIN_NAME, PLATFORM_NAME, RingIntercomFilterPlatform);
};
export { RingIntercomFilterPlatform };
