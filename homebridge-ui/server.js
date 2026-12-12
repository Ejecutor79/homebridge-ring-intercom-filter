/*
 * Custom settings UI server: Ring login (email, password, 2-step code) from the Homebridge UI.
 * The refresh token goes back to the page, which stores it in the plugin config;
 * the plugin then copies it to ~/.homebridge/ring-intercom/token and keeps it updated.
 */
import fs from 'node:fs';
import path from 'node:path';
import { HomebridgePluginUiServer, RequestError } from '@homebridge/plugin-ui-utils';
import { RingRestClient } from 'ring-client-api/rest-client';

class UiServer extends HomebridgePluginUiServer {
  constructor() {
    super();
    this.client = null;
    this.onRequest('/status', () => ({
      tokenFile: !!this.homebridgeStoragePath && fs.existsSync(path.join(this.homebridgeStoragePath, 'ring-intercom', 'token')),
    }));
    this.onRequest('/login', (body) => this.login(body));
    this.onRequest('/code', (body) => this.code(body));
    this.ready();
  }

  async login({ email, password }) {
    if (!email || !password) throw new RequestError('Email and password are required', {});
    this.client = new RingRestClient({ email, password, controlCenterDisplayName: 'Homebridge Ring Intercom Filter' });
    try {
      const auth = await this.client.getCurrentAuth();
      return { refreshToken: auth.refresh_token };
    } catch (e) {
      if (this.client.promptFor2fa) return { codeRequired: true, prompt: this.client.promptFor2fa };
      throw new RequestError(e?.message || 'Login failed', {});
    }
  }

  async code({ code }) {
    if (!this.client) throw new RequestError('Start again with email and password', {});
    try {
      const auth = await this.client.getAuth(String(code || '').trim());
      this.client = null;
      return { refreshToken: auth.refresh_token };
    } catch (e) {
      throw new RequestError('Invalid code, try again', {});
    }
  }
}

(() => new UiServer())();
