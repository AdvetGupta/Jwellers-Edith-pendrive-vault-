const API = {
  _token: localStorage.getItem('jwe_token') || null,
  _listeners: [],

  init() {
    this._token = localStorage.getItem('jwe_token') || null;
  },

  getToken() {
    return this._token;
  },

  setToken(token) {
    this._token = token;
    if (token) {
      localStorage.setItem('jwe_token', token);
    } else {
      localStorage.removeItem('jwe_token');
    }
  },

  clearToken() {
    this.setToken(null);
  },

  async invoke(channel, data = {}) {
    let payload;
    if (typeof data === 'string') {
      payload = { url: data, value: data, _token: this._token };
    } else if (data && typeof data === 'object' && !Array.isArray(data)) {
      payload = { ...data, _token: this._token };
    } else {
      payload = { value: data, _token: this._token };
    }
    const result = await window.jwellersEdith.invoke(channel, payload);
    if (result && result.success === false) {
      const errObj = result.error;
      const msg = typeof errObj === 'string'
        ? errObj
        : (errObj && errObj.message ? errObj.message : 'Operation failed');
      const err = new Error(msg);
      if (errObj && typeof errObj === 'object') {
        err.code = errObj.code;
        err.details = errObj.details;
      }
      throw err;
    }
    if (result && result.success === true) {
      return Object.prototype.hasOwnProperty.call(result, 'data') ? result.data : result;
    }
    return result;
  },

  on(channel, callback) {
    return window.jwellersEdith.on(channel, callback);
  }
};

API.init();
