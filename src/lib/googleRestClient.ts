import crypto from 'crypto';
import { Readable } from 'stream';

const DRIVE_API_BASE = 'https://www.googleapis.com/drive/v3';
const DRIVE_UPLOAD_BASE = 'https://www.googleapis.com/upload/drive/v3';
const SHEETS_API_BASE = 'https://sheets.googleapis.com/v4';

export interface LightGoogleApiResponse<T = any> {
  data: T;
  headers: Record<string, string>;
  status: number;
}

export interface LightDriveClient {
  files: {
    get: (
      params: {
        fileId: string;
        fields?: string;
        alt?: string;
        supportsAllDrives?: boolean;
      },
      options?: { responseType?: 'json' | 'stream' | 'arraybuffer' }
    ) => Promise<LightGoogleApiResponse<any>>;
    create: (params: {
      requestBody?: Record<string, any>;
      media?: {
        mimeType?: string;
        body: Buffer | Uint8Array | Readable | string;
      };
      supportsAllDrives?: boolean;
      fields?: string;
    }) => Promise<LightGoogleApiResponse<any>>;
    list: (params: {
      q?: string;
      pageSize?: number;
      pageToken?: string;
      supportsAllDrives?: boolean;
      includeItemsFromAllDrives?: boolean;
      fields?: string;
    }) => Promise<LightGoogleApiResponse<any>>;
    copy: (params: {
      fileId: string;
      requestBody?: Record<string, any>;
      supportsAllDrives?: boolean;
      fields?: string;
    }) => Promise<LightGoogleApiResponse<any>>;
    update: (params: {
      fileId: string;
      addParents?: string;
      removeParents?: string;
      supportsAllDrives?: boolean;
      enforceSingleParent?: boolean;
      fields?: string;
      requestBody?: Record<string, any>;
    }) => Promise<LightGoogleApiResponse<any>>;
    delete: (params: {
      fileId: string;
      supportsAllDrives?: boolean;
    }) => Promise<LightGoogleApiResponse<any>>;
  };
  permissions: {
    list: (params: {
      fileId: string;
      fields?: string;
      pageSize?: number;
      pageToken?: string;
      supportsAllDrives?: boolean;
    }) => Promise<LightGoogleApiResponse<any>>;
    create: (params: {
      fileId: string;
      supportsAllDrives?: boolean;
      sendNotificationEmail?: boolean;
      transferOwnership?: boolean;
      moveToNewOwnersRoot?: boolean;
      fields?: string;
      requestBody: Record<string, any>;
    }) => Promise<LightGoogleApiResponse<any>>;
    update: (params: {
      fileId: string;
      permissionId: string;
      supportsAllDrives?: boolean;
      transferOwnership?: boolean;
      fields?: string;
      requestBody: Record<string, any>;
    }) => Promise<LightGoogleApiResponse<any>>;
  };
}

export interface LightSheetsClient {
  spreadsheets: {
    get: (params: {
      spreadsheetId: string;
      fields?: string;
    }) => Promise<LightGoogleApiResponse<any>>;
    batchUpdate: (params: {
      spreadsheetId: string;
      requestBody: Record<string, any>;
    }) => Promise<LightGoogleApiResponse<any>>;
    values: {
      get: (params: {
        spreadsheetId: string;
        range: string;
      }) => Promise<LightGoogleApiResponse<any>>;
      batchGet: (params: {
        spreadsheetId: string;
        ranges: string[];
      }) => Promise<LightGoogleApiResponse<any>>;
      batchClear: (params: {
        spreadsheetId: string;
        requestBody: { ranges: string[] };
      }) => Promise<LightGoogleApiResponse<any>>;
      append: (params: {
        spreadsheetId: string;
        range: string;
        valueInputOption?: string;
        insertDataOption?: 'OVERWRITE' | 'INSERT_ROWS';
        requestBody: Record<string, any>;
      }) => Promise<LightGoogleApiResponse<any>>;
      batchUpdate: (params: {
        spreadsheetId: string;
        requestBody: Record<string, any>;
      }) => Promise<LightGoogleApiResponse<any>>;
    };
  };
}

async function resolveBearerToken(auth: any): Promise<string> {
  if (!auth) {
    throw new Error('Google Auth client tidak tersedia.');
  }
  if (typeof auth === 'string') {
    return auth;
  }
  // Fast path: OAuth2Client constructed purely with a live access_token (no refresh_token/private key)
  if (
    auth.credentials &&
    typeof auth.credentials.access_token === 'string' &&
    auth.credentials.access_token &&
    !auth.credentials.refresh_token &&
    !auth.key
  ) {
    return auth.credentials.access_token;
  }
  if (typeof auth.getAccessToken === 'function') {
    const res = await auth.getAccessToken();
    const token = typeof res === 'string' ? res : res?.token;
    if (token) return token;
  }
  if (auth.credentials?.access_token) {
    return String(auth.credentials.access_token);
  }
  throw new Error('Gagal mendapatkan Google Access Token.');
}

function headersToRecord(headers: Headers): Record<string, string> {
  const rec: Record<string, string> = {};
  headers.forEach((value, key) => {
    rec[key.toLowerCase()] = value;
  });
  return rec;
}

async function buildApiError(res: Response): Promise<Error> {
  let errData: any = null;
  let errMessage = `Google API request failed (HTTP ${res.status})`;
  try {
    const text = await res.text();
    if (text) {
      try {
        errData = JSON.parse(text);
        if (errData?.error?.message) {
          errMessage = errData.error.message;
        } else if (typeof errData?.message === 'string') {
          errMessage = errData.message;
        } else {
          errMessage = text.slice(0, 300);
        }
      } catch {
        errMessage = text.slice(0, 300);
      }
    }
  } catch {
    // Keep default status message
  }

  const err: any = new Error(errMessage);
  err.status = res.status;
  err.code = res.status;
  err.response = {
    status: res.status,
    data: errData ?? { error: { message: errMessage, code: res.status } }
  };
  return err;
}

async function toBuffer(body: Buffer | Uint8Array | Readable | string): Promise<Buffer> {
  if (Buffer.isBuffer(body)) return body;
  if (body instanceof Uint8Array) return Buffer.from(body);
  if (typeof body === 'string') return Buffer.from(body, 'utf-8');
  const chunks: Buffer[] = [];
  for await (const chunk of body) {
    chunks.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk));
  }
  return Buffer.concat(chunks);
}

function sanitizeHeaderMime(mimeType?: string): string {
  const cleaned = String(mimeType || 'application/octet-stream')
    .replace(/[\r\n;]/g, '')
    .trim();
  return /^[a-zA-Z0-9.+_-]+\/[a-zA-Z0-9.+_-]+$/.test(cleaned)
    ? cleaned
    : 'application/octet-stream';
}

async function googleFetch(
  auth: any,
  url: string,
  init: RequestInit = {},
  responseType: 'json' | 'stream' | 'arraybuffer' = 'json'
): Promise<LightGoogleApiResponse<any>> {
  const token = await resolveBearerToken(auth);
  const reqHeaders: Record<string, string> = {
    Authorization: `Bearer ${token}`,
    ...(init.headers as Record<string, string> | undefined)
  };

  const res = await fetch(url, {
    ...init,
    headers: reqHeaders
  });

  if (!res.ok) {
    throw await buildApiError(res);
  }

  const headers = headersToRecord(res.headers);

  if (responseType === 'stream') {
    if (!res.body) {
      return { data: Readable.from([]), headers, status: res.status };
    }
    return {
      data: Readable.fromWeb(res.body as any),
      headers,
      status: res.status
    };
  }

  if (responseType === 'arraybuffer') {
    const ab = await res.arrayBuffer();
    return { data: ab, headers, status: res.status };
  }

  if (res.status === 204) {
    return { data: {}, headers, status: res.status };
  }

  const text = await res.text();
  if (!text) {
    return { data: {}, headers, status: res.status };
  }

  try {
    return { data: JSON.parse(text), headers, status: res.status };
  } catch {
    return { data: text, headers, status: res.status };
  }
}

export function createLightDriveClient(auth: any): LightDriveClient {
  return {
    files: {
      async get(params, options) {
        const qs = new URLSearchParams();
        if (params.fields) qs.set('fields', params.fields);
        if (params.alt) qs.set('alt', params.alt);
        if (params.supportsAllDrives) qs.set('supportsAllDrives', 'true');
        const queryStr = qs.toString();
        const url = `${DRIVE_API_BASE}/files/${encodeURIComponent(params.fileId)}${queryStr ? `?${queryStr}` : ''}`;
        return googleFetch(auth, url, { method: 'GET' }, options?.responseType || 'json');
      },

      async create(params) {
        const qs = new URLSearchParams();
        if (params.supportsAllDrives) qs.set('supportsAllDrives', 'true');
        if (params.fields) qs.set('fields', params.fields);

        if (params.media) {
          qs.set('uploadType', 'multipart');
          const boundary = `dioms_boundary_${crypto.randomBytes(16).toString('hex')}`;
          const metadataJson = JSON.stringify(params.requestBody || {});
          const safeMime = sanitizeHeaderMime(params.media.mimeType);
          const mediaBuffer = await toBuffer(params.media.body);

          const preamble = Buffer.from(
            `--${boundary}\r\n` +
              `Content-Type: application/json; charset=UTF-8\r\n\r\n` +
              `${metadataJson}\r\n` +
              `--${boundary}\r\n` +
              `Content-Type: ${safeMime}\r\n\r\n`,
            'utf-8'
          );
          const epilogue = Buffer.from(`\r\n--${boundary}--`, 'utf-8');
          const multipartBody = Buffer.concat([preamble, mediaBuffer, epilogue]);

          const url = `${DRIVE_UPLOAD_BASE}/files?${qs.toString()}`;
          return googleFetch(auth, url, {
            method: 'POST',
            headers: {
              'Content-Type': `multipart/related; boundary=${boundary}`,
              'Content-Length': String(multipartBody.length)
            },
            body: new Uint8Array(multipartBody)
          });
        }

        const queryStr = qs.toString();
        const url = `${DRIVE_API_BASE}/files${queryStr ? `?${queryStr}` : ''}`;
        return googleFetch(auth, url, {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify(params.requestBody || {})
        });
      },

      async list(params) {
        const qs = new URLSearchParams();
        if (params.q) qs.set('q', params.q);
        if (typeof params.pageSize === 'number') qs.set('pageSize', String(params.pageSize));
        if (params.pageToken) qs.set('pageToken', params.pageToken);
        if (params.supportsAllDrives) qs.set('supportsAllDrives', 'true');
        if (params.includeItemsFromAllDrives) qs.set('includeItemsFromAllDrives', 'true');
        if (params.fields) qs.set('fields', params.fields);
        const url = `${DRIVE_API_BASE}/files?${qs.toString()}`;
        return googleFetch(auth, url, { method: 'GET' });
      },

      async copy(params) {
        const qs = new URLSearchParams();
        if (params.supportsAllDrives) qs.set('supportsAllDrives', 'true');
        if (params.fields) qs.set('fields', params.fields);
        const queryStr = qs.toString();
        const url = `${DRIVE_API_BASE}/files/${encodeURIComponent(params.fileId)}/copy${queryStr ? `?${queryStr}` : ''}`;
        return googleFetch(auth, url, {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify(params.requestBody || {})
        });
      },

      async update(params) {
        const qs = new URLSearchParams();
        if (params.addParents) qs.set('addParents', params.addParents);
        if (params.removeParents) qs.set('removeParents', params.removeParents);
        if (params.supportsAllDrives) qs.set('supportsAllDrives', 'true');
        if (params.enforceSingleParent) qs.set('enforceSingleParent', 'true');
        if (params.fields) qs.set('fields', params.fields);
        const queryStr = qs.toString();
        const url = `${DRIVE_API_BASE}/files/${encodeURIComponent(params.fileId)}${queryStr ? `?${queryStr}` : ''}`;
        return googleFetch(auth, url, {
          method: 'PATCH',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify(params.requestBody || {})
        });
      },

      async delete(params) {
        const qs = new URLSearchParams();
        if (params.supportsAllDrives) qs.set('supportsAllDrives', 'true');
        const queryStr = qs.toString();
        const url = `${DRIVE_API_BASE}/files/${encodeURIComponent(params.fileId)}${queryStr ? `?${queryStr}` : ''}`;
        return googleFetch(auth, url, { method: 'DELETE' });
      }
    },

    permissions: {
      async list(params) {
        const qs = new URLSearchParams();
        if (params.fields) qs.set('fields', params.fields);
        if (typeof params.pageSize === 'number') qs.set('pageSize', String(params.pageSize));
        if (params.pageToken) qs.set('pageToken', params.pageToken);
        if (params.supportsAllDrives) qs.set('supportsAllDrives', 'true');
        const queryStr = qs.toString();
        const url = `${DRIVE_API_BASE}/files/${encodeURIComponent(params.fileId)}/permissions${queryStr ? `?${queryStr}` : ''}`;
        return googleFetch(auth, url, { method: 'GET' });
      },
      async create(params) {
        const qs = new URLSearchParams();
        if (params.supportsAllDrives) qs.set('supportsAllDrives', 'true');
        if (typeof params.sendNotificationEmail === 'boolean') {
          qs.set('sendNotificationEmail', String(params.sendNotificationEmail));
        }
        if (params.transferOwnership) qs.set('transferOwnership', 'true');
        if (params.moveToNewOwnersRoot) qs.set('moveToNewOwnersRoot', 'true');
        if (params.fields) qs.set('fields', params.fields);
        const queryStr = qs.toString();
        const url = `${DRIVE_API_BASE}/files/${encodeURIComponent(params.fileId)}/permissions${queryStr ? `?${queryStr}` : ''}`;
        return googleFetch(auth, url, {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify(params.requestBody || {})
        });
      },
      async update(params) {
        const qs = new URLSearchParams();
        if (params.supportsAllDrives) qs.set('supportsAllDrives', 'true');
        if (params.transferOwnership) qs.set('transferOwnership', 'true');
        if (params.fields) qs.set('fields', params.fields);
        const queryStr = qs.toString();
        const url = `${DRIVE_API_BASE}/files/${encodeURIComponent(params.fileId)}/permissions/${encodeURIComponent(params.permissionId)}${queryStr ? `?${queryStr}` : ''}`;
        return googleFetch(auth, url, {
          method: 'PATCH',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify(params.requestBody || {})
        });
      }
    }
  };
}

export function createLightSheetsClient(auth: any): LightSheetsClient {
  return {
    spreadsheets: {
      async get(params) {
        const qs = new URLSearchParams();
        if (params.fields) qs.set('fields', params.fields);
        const queryStr = qs.toString();
        const url = `${SHEETS_API_BASE}/spreadsheets/${encodeURIComponent(params.spreadsheetId)}${queryStr ? `?${queryStr}` : ''}`;
        return googleFetch(auth, url, { method: 'GET' });
      },
      async batchUpdate(params) {
        const url = `${SHEETS_API_BASE}/spreadsheets/${encodeURIComponent(params.spreadsheetId)}:batchUpdate`;
        return googleFetch(auth, url, {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify(params.requestBody || {})
        });
      },
      values: {
        async get(params) {
          const url = `${SHEETS_API_BASE}/spreadsheets/${encodeURIComponent(params.spreadsheetId)}/values/${encodeURIComponent(params.range)}`;
          return googleFetch(auth, url, { method: 'GET' });
        },
        async batchGet(params) {
          const qs = new URLSearchParams();
          for (const range of params.ranges || []) {
            qs.append('ranges', range);
          }
          const url = `${SHEETS_API_BASE}/spreadsheets/${encodeURIComponent(params.spreadsheetId)}/values:batchGet?${qs.toString()}`;
          return googleFetch(auth, url, { method: 'GET' });
        },
        async batchClear(params) {
          const url = `${SHEETS_API_BASE}/spreadsheets/${encodeURIComponent(params.spreadsheetId)}/values:batchClear`;
          return googleFetch(auth, url, {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify(params.requestBody || { ranges: [] })
          });
        },
        async append(params) {
          const qs = new URLSearchParams();
          qs.set('valueInputOption', params.valueInputOption || 'USER_ENTERED');
          qs.set('insertDataOption', params.insertDataOption || 'INSERT_ROWS');
          const url = `${SHEETS_API_BASE}/spreadsheets/${encodeURIComponent(params.spreadsheetId)}/values/${encodeURIComponent(params.range)}:append?${qs.toString()}`;
          const doAppend = () =>
            googleFetch(auth, url, {
              method: 'POST',
              headers: { 'Content-Type': 'application/json' },
              body: JSON.stringify(params.requestBody || {})
            });

          try {
            return await doAppend();
          } catch (err: any) {
            const status = Number(err?.status || err?.code || err?.response?.status || 0);
            const msg = String(err?.message || '');
            const isGridLimitError =
              status === 400 &&
              /exceeds grid limits|grid limits|max rows|max columns|out of bounds/i.test(msg);

            if (!isGridLimitError) {
              throw err;
            }

            // Extract target sheet title from A1 range (e.g. "Activity!A1" or "'My Sheet'!A1")
            const rawSheetPart = String(params.range || '').split('!')[0].trim();
            const sheetTitle = rawSheetPart.replace(/^'+|'+$/g, '').replace(/''/g, "'");
            if (!sheetTitle) {
              throw err;
            }

            try {
              const metaUrl = `${SHEETS_API_BASE}/spreadsheets/${encodeURIComponent(params.spreadsheetId)}?fields=${encodeURIComponent('sheets(properties(sheetId,title,gridProperties(rowCount,columnCount)))')}`;
              const metaRes = await googleFetch(auth, metaUrl, { method: 'GET' });
              const sheets: any[] = Array.isArray(metaRes.data?.sheets) ? metaRes.data.sheets : [];
              const targetNorm = sheetTitle.toLowerCase();
              const matched = sheets.find(
                (s) => String(s?.properties?.title || '').trim().toLowerCase() === targetNorm
              );
              if (!matched || typeof matched.properties?.sheetId !== 'number') {
                throw err;
              }

              const rowsToWrite = Array.isArray(params.requestBody?.values)
                ? params.requestBody.values
                : [];
              const requiredCols = rowsToWrite.reduce(
                (max: number, r: any) => (Array.isArray(r) ? Math.max(max, r.length) : max),
                0
              );
              const currentCols = Number(matched.properties?.gridProperties?.columnCount || 0);
              const rowsToAdd = Math.max(500, rowsToWrite.length + 100);

              const batchRequests: any[] = [
                {
                  appendDimension: {
                    sheetId: matched.properties.sheetId,
                    dimension: 'ROWS',
                    length: rowsToAdd
                  }
                }
              ];

              if (requiredCols > currentCols) {
                batchRequests.push({
                  appendDimension: {
                    sheetId: matched.properties.sheetId,
                    dimension: 'COLUMNS',
                    length: requiredCols - currentCols
                  }
                });
              }

              const batchUrl = `${SHEETS_API_BASE}/spreadsheets/${encodeURIComponent(params.spreadsheetId)}:batchUpdate`;
              await googleFetch(auth, batchUrl, {
                method: 'POST',
                headers: { 'Content-Type': 'application/json' },
                body: JSON.stringify({ requests: batchRequests })
              });

              return await doAppend();
            } catch {
              throw err;
            }
          }
        },
        async batchUpdate(params) {
          const url = `${SHEETS_API_BASE}/spreadsheets/${encodeURIComponent(params.spreadsheetId)}/values:batchUpdate`;
          return googleFetch(auth, url, {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify(params.requestBody || {})
          });
        }
      }
    }
  };
}
