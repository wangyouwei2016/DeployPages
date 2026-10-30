export class ApiClient {
  constructor({ baseUrl, apiKey }) {
    this.baseUrl = baseUrl.replace(/\/$/, '');
    this.apiKey = apiKey;
  }

  async request(method, path, { json, formData, headers = {} } = {}) {
    const url = `${this.baseUrl}${path}`;
    const opts = {
      method,
      headers: {
        Authorization: `Bearer ${this.apiKey}`,
        ...headers,
      },
    };

    if (json !== undefined) {
      opts.headers['Content-Type'] = 'application/json';
      opts.body = JSON.stringify(json);
    } else if (formData !== undefined) {
      opts.body = formData;
    }

    const res = await fetch(url, opts);
    const text = await res.text();
    let body = null;
    if (text) {
      try {
        body = JSON.parse(text);
      } catch {
        body = text;
      }
    }

    if (!res.ok) {
      const message = body?.error || body?.message || text || res.statusText;
      const err = new Error(`${method} ${path} failed: ${res.status} ${message}`);
      err.status = res.status;
      err.body = body;
      throw err;
    }

    return body;
  }

  get(path) {
    return this.request('GET', path);
  }

  post(path, json) {
    return this.request('POST', path, { json });
  }

  postMultipart(path, formData) {
    return this.request('POST', path, { formData });
  }
}
