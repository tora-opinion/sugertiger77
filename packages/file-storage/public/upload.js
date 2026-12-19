// Constants
const SMALL_FILE_THRESHOLD = 10 * 1024 * 1024; // 10MB
const DEFAULT_PART_SIZE = 95 * 1024 * 1024; // 95MiB
const PART_CONCURRENCY = 8;
const PART_MAX_RETRIES = 3;
const RETRY_BASE_DELAY_MS = 500;
const PROGRESS_UPDATE_INTERVAL_MS = 500;
const MAX_FILE_SIZE_LABEL = '927GiB';

// DOM Elements - Upload
const apiKeyInput = document.getElementById('apiKey');
const dropzone = document.getElementById('dropzone');
const fileInput = document.getElementById('fileInput');
const selectBtn = document.getElementById('selectBtn');
const progressSection = document.getElementById('progressSection');
const fileName = document.getElementById('fileName');
const progressPercent = document.getElementById('progressPercent');
const progressFill = document.getElementById('progressFill');
const progressStatus = document.getElementById('progressStatus');
const progressDetail = document.getElementById('progressDetail');
const resultSection = document.getElementById('resultSection');
const resultTitle = document.getElementById('resultTitle');
const resultList = document.getElementById('resultList');
const resetBtn = document.getElementById('resetBtn');
const errorSection = document.getElementById('errorSection');
const errorMessage = document.getElementById('errorMessage');
const errorResetBtn = document.getElementById('errorResetBtn');

// DOM Elements - Delete
const deleteFileIdInput = document.getElementById('deleteFileId');
const deleteTokenInputField = document.getElementById('deleteTokenInput');
const deleteBtn = document.getElementById('deleteBtn');
const deleteResult = document.getElementById('deleteResult');
const deleteError = document.getElementById('deleteError');
const deleteErrorMessage = document.getElementById('deleteErrorMessage');

// DOM Elements - Tabs
const tabs = document.querySelectorAll('.tab');
const tabContents = document.querySelectorAll('.tab-content');

// State
let isUploading = false;

// Tab switching
tabs.forEach(tab => {
  tab.addEventListener('click', () => {
    const tabId = tab.dataset.tab;

    tabs.forEach(t => t.classList.remove('active'));
    tabContents.forEach(c => c.classList.remove('active'));

    tab.classList.add('active');
    document.getElementById(`${tabId}-tab`).classList.add('active');
  });
});

// Upload Event Listeners
selectBtn.addEventListener('click', () => fileInput.click());
fileInput.addEventListener('change', handleFileSelect);
resetBtn.addEventListener('click', resetUI);
errorResetBtn.addEventListener('click', resetUI);

// Copy buttons
document.addEventListener('click', (event) => {
  const btn = event.target.closest('.btn-copy');
  if (!btn) return;

  const value = btn.dataset.copyValue;
  const inputId = btn.dataset.copy;
  const inputValue = inputId ? document.getElementById(inputId)?.value : '';
  const text = value || inputValue || '';
  if (!text) return;

  navigator.clipboard.writeText(text);
  btn.textContent = 'Copied!';
  setTimeout(() => btn.textContent = 'Copy', 2000);
});

// Drag and drop
dropzone.addEventListener('dragover', (e) => {
  e.preventDefault();
  dropzone.classList.add('dragover');
});

dropzone.addEventListener('dragleave', () => {
  dropzone.classList.remove('dragover');
});

dropzone.addEventListener('drop', (e) => {
  e.preventDefault();
  dropzone.classList.remove('dragover');
  if (e.dataTransfer.files.length > 0) {
    handleFiles(e.dataTransfer.files);
  }
});

dropzone.addEventListener('click', (e) => {
  if (e.target === selectBtn) return;
  fileInput.click();
});

// Delete Event Listeners
deleteBtn.addEventListener('click', handleDelete);

function handleFileSelect(e) {
  if (e.target.files.length > 0) {
    handleFiles(e.target.files);
  }
}

async function handleFiles(fileList) {
  if (isUploading) return;

  const files = Array.from(fileList).filter(file => file && file.size > 0);
  if (files.length === 0) return;

  const apiKey = apiKeyInput.value.trim();
  if (!apiKey) {
    showError('Please enter an API key');
    return;
  }

  if (!apiKey.match(/^fsk_[a-f0-9]{32}$/i)) {
    showError('Invalid API key format');
    return;
  }

  isUploading = true;
  showProgress(files);

  const results = [];
  const failures = [];

  try {
    updateStatus('Connecting...');
    try {
      wsControl = await WsClient.connect(apiKey);
      useWs = true;
    } catch (err) {
      wsControl = null;
      useWs = false;
      if (err && err.auth) {
        showError('Invalid API key');
        return;
      }
      // WebSocketに繋がらない環境 → 従来のHTTPにフォールバック
    }

    for (let index = 0; index < files.length; index++) {
      const file = files[index];
      showFileProgress(file, index + 1, files.length);

      try {
        const result = await uploadSingleFile(file, apiKey);
        results.push({ fileName: file.name, size: file.size, ...result });
      } catch (err) {
        failures.push({
          fileName: file.name,
          size: file.size,
          error: err.message || 'Upload failed',
        });
      }
    }

    showResults(results, failures);
  } finally {
    if (wsControl) wsControl.close();
    wsControl = null;
    isUploading = false;
  }
}

async function uploadSingleFile(file, apiKey) {
  if (useWs) {
    try {
      return await (file.size <= SMALL_FILE_THRESHOLD
        ? uploadSmallFileWs(file, apiKey)
        : uploadLargeFileWs(file, apiKey));
    } catch (err) {
      if (!(err && err.transport)) throw err;
      if (wsControl) wsControl.close();
      wsControl = null;
      return file.size <= SMALL_FILE_THRESHOLD
        ? uploadSmallFile(file, apiKey)
        : uploadLargeFile(file, apiKey);
    }
  }
  if (file.size <= SMALL_FILE_THRESHOLD) {
    return uploadSmallFile(file, apiKey);
  }
  return uploadLargeFile(file, apiKey);
}

// ---------- WebSocket transport (POST/PUT/DELETE 不要) ----------
const WS_FRAME_BYTES = 2 * 1024 * 1024;
const WS_BUFFERED_PUT_LIMIT = 2 * 1024 * 1024;
const WS_WINDOW_BYTES = 4 * 1024 * 1024;
const WS_CONNECT_TIMEOUT_MS = 8000;
const WS_PING_INTERVAL_MS = 20000;

let useWs = false;
let wsControl = null;

class WsClient {
  constructor(ws) {
    this.ws = ws;
    this.rid = 0;
    this.pending = null;
    this.waiters = [];
    this.closed = false;
    this.pingTimer = 0;
  }

  static connect(apiKey) {
    return new Promise((resolve, reject) => {
      const proto = location.protocol === 'https:' ? 'wss:' : 'ws:';
      let ws;
      try {
        ws = new WebSocket(`${proto}//${location.host}/api/ws`, [
          'file-storage-v1',
          `bearer.${apiKey}`,
        ]);
      } catch (err) {
        err.transport = true;
        reject(err);
        return;
      }
      ws.binaryType = 'arraybuffer';
      const client = new WsClient(ws);
      let settled = false;
      const fail = (err) => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        client.close();
        reject(err);
      };
      const transportError = (msg) => Object.assign(new Error(msg), { transport: true });
      const timer = setTimeout(() => fail(transportError('WebSocket connect timeout')), WS_CONNECT_TIMEOUT_MS);

      ws.onmessage = (event) => client.onMessage(event);
      ws.onclose = () => {
        client.onClosed();
        fail(transportError('WebSocket closed'));
      };
      ws.onerror = () => fail(transportError('WebSocket error'));
      ws.onopen = () => {
        settled = true;
        clearTimeout(timer);
        client.pingTimer = setInterval(() => {
          if (!client.closed) {
            try { ws.send(JSON.stringify({ op: 'ping' })); } catch { /* ignore */ }
          }
        }, WS_PING_INTERVAL_MS);
        resolve(client);
      };
    });
  }

  onMessage(event) {
    if (typeof event.data !== 'string') return;
    let msg;
    try { msg = JSON.parse(event.data); } catch { return; }
    const st = this.pending;
    if (msg.t === 'pong' || !st) return;
    if (msg.t === 'ack') {
      st.acked += msg.n || 0;
      if (st.onProgress) st.onProgress(st.acked);
      this.wake();
      return;
    }
    if (msg.rid !== undefined && msg.rid !== st.rid) return;
    this.pending = null;
    st.done = true;
    if (msg.t === 'error') {
      const err = new Error(msg.error || 'Request failed');
      err.code = msg.code;
      if (msg.code === 401) err.auth = true;
      st.reject(err);
    } else {
      st.resolve(msg);
    }
    this.wake();
  }

  onClosed() {
    this.closed = true;
    clearInterval(this.pingTimer);
    const st = this.pending;
    this.pending = null;
    if (st) {
      st.done = true;
      st.reject(Object.assign(new Error('WebSocket connection lost'), { transport: true }));
    }
    this.wake();
  }

  wake() {
    const waiters = this.waiters;
    this.waiters = [];
    waiters.forEach((resolve) => resolve());
  }

  request(msg, onProgress) {
    return new Promise((resolve, reject) => {
      if (this.closed || this.ws.readyState > 1) {
        reject(Object.assign(new Error('WebSocket is closed'), { transport: true }));
        return;
      }
      const rid = ++this.rid;
      this.pending = { rid, resolve, reject, acked: 0, done: false, onProgress };
      try {
        this.ws.send(JSON.stringify({ ...msg, rid }));
      } catch (err) {
        this.pending = null;
        reject(err);
      }
    });
  }

  // ヘッダ送信 → blobをフレーム分割で送信(ACKでウィンドウ制御) → 最終レスポンスを待つ
  async transfer(header, blob, onProgress) {
    const promise = this.request(header, onProgress);
    const st = this.pending;
    try {
      for (let offset = 0; offset < blob.size; offset += WS_FRAME_BYTES) {
        while (st && !st.done && offset - st.acked > WS_WINDOW_BYTES) {
          await new Promise((resolve) => this.waiters.push(resolve));
        }
        if (!st || st.done) break;
        const buf = await blob.slice(offset, offset + WS_FRAME_BYTES).arrayBuffer();
        if (this.closed || st.done) break;
        this.ws.send(buf);
      }
    } catch (err) {
      this.close();
    }
    return promise;
  }

  close() {
    this.closed = true;
    clearInterval(this.pingTimer);
    try { this.ws.close(); } catch { /* ignore */ }
  }
}

async function ensureWsControl(apiKey) {
  if (!wsControl || wsControl.closed || wsControl.ws.readyState !== 1) {
    wsControl = await WsClient.connect(apiKey);
  }
  return wsControl;
}

async function uploadSmallFileWs(file, apiKey) {
  if (file.size > WS_BUFFERED_PUT_LIMIT) {
    throw Object.assign(new Error('Use HTTP for this buffered upload'), { transport: true });
  }
  updateDetail(`${formatBytes(file.size)} / direct upload (WebSocket)`);
  const client = await ensureWsControl(apiKey);
  const data = await client.transfer(
    {
      op: 'put',
      filename: file.name,
      contentType: file.type || 'application/octet-stream',
      size: file.size,
    },
    file,
    (acked) => updateProgress(Math.round((acked / file.size) * 100)),
  );
  updateProgress(100);
  if (!data.success) throw new Error(data.error || 'Upload failed');
  return data;
}

async function uploadLargeFileWs(file, apiKey) {
  updateStatus('Starting multipart upload (WebSocket)...');
  const control = await ensureWsControl(apiKey);
  const startData = await control.request({
    op: 'start',
    filename: file.name,
    contentType: file.type || 'application/octet-stream',
    size: file.size,
  });
  const { uploadId } = startData;
  const partSize = Number.isFinite(startData.partSize) && startData.partSize > 0
    ? startData.partSize
    : DEFAULT_PART_SIZE;
  const totalParts = Math.ceil(file.size / partSize);
  updateDetail(`${formatBytes(file.size)} / ${totalParts} parts / ${formatBytes(partSize)} each (WebSocket)`);
  const parts = new Array(totalParts);
  const partLoadedBytes = new Array(totalParts).fill(0);
  let completedParts = 0;
  let sawTransportFailure = false;
  const workerClients = [];

  let lastProgressUpdateAt = 0;
  let pendingProgressTimer = 0;
  const updateTotalProgressNow = () => {
    pendingProgressTimer = 0;
    lastProgressUpdateAt = Date.now();
    const uploaded = partLoadedBytes.reduce((sum, loaded) => sum + loaded, 0);
    updateProgress(Math.round((uploaded / file.size) * 100));
  };
  const updateTotalProgress = () => {
    const now = Date.now();
    if (now - lastProgressUpdateAt >= PROGRESS_UPDATE_INTERVAL_MS) {
      updateTotalProgressNow();
    } else if (!pendingProgressTimer) {
      pendingProgressTimer = window.setTimeout(
        updateTotalProgressNow,
        PROGRESS_UPDATE_INTERVAL_MS - (now - lastProgressUpdateAt),
      );
    }
  };

  try {
    updateStatus(`Uploading parts... (0/${totalParts})`);
    let nextPartNumber = 1;
    const workerCount = Math.min(PART_CONCURRENCY, totalParts);

    const uploadWorker = async () => {
      let client = null;
      try {
        while (nextPartNumber <= totalParts) {
          const partNumber = nextPartNumber++;
          const start = (partNumber - 1) * partSize;
          const chunk = file.slice(start, Math.min(start + partSize, file.size));
          const partIndex = partNumber - 1;
          let lastError = new Error(`Failed to upload part ${partNumber}`);
          let result = null;

          for (let attempt = 0; attempt <= PART_MAX_RETRIES; attempt++) {
            try {
              partLoadedBytes[partIndex] = 0;
              if (!client || client.closed) {
                client = await WsClient.connect(apiKey);
                workerClients.push(client);
              }
              result = await client.transfer(
                { op: 'part', uploadId, partNumber, length: chunk.size },
                chunk,
                (acked) => {
                  partLoadedBytes[partIndex] = acked;
                  updateTotalProgress();
                },
              );
              break;
            } catch (err) {
              lastError = err instanceof Error ? err : lastError;
              if (err && err.transport) sawTransportFailure = true;
              if (client) client.close();
              client = null;
              if (err && err.auth) break;
              if (attempt === PART_MAX_RETRIES) break;
              updateStatus(`Part ${partNumber} retry ${attempt + 1}/${PART_MAX_RETRIES}...`);
              await wait(RETRY_BASE_DELAY_MS * (2 ** attempt));
            }
          }

          if (!result) throw lastError;
          parts[partIndex] = { partNumber: result.partNumber, etag: result.etag };
          partLoadedBytes[partIndex] = chunk.size;
          completedParts += 1;
          updateTotalProgress();
          updateStatus(`Uploading parts... (${completedParts}/${totalParts})`);
        }
      } finally {
        if (client) client.close();
      }
    };

    const workerResults = await Promise.allSettled(
      Array.from({ length: workerCount }, () => uploadWorker()),
    );
    const failedWorker = workerResults.find(result => result.status === 'rejected');
    if (failedWorker) throw failedWorker.reason;

    if (parts.includes(undefined)) throw new Error('Some parts failed to upload');

    updateStatus('Completing upload...');
    const completeClient = await ensureWsControl(apiKey);
    const completeData = await completeClient.request({ op: 'complete', uploadId, parts });
    if (!completeData.success) throw new Error(completeData.error || 'Failed to complete upload');
    updateProgress(100);
    return completeData;
  } catch (err) {
    const failure = err instanceof Error ? err : new Error('Upload failed');
    if (sawTransportFailure) failure.transport = true;
    if (failure.transport && !parts.includes(undefined)) {
      try {
        const response = await fetch(`/api/upload/${uploadId}/complete`, {
          method: 'POST',
          headers: {
            'Authorization': `Bearer ${apiKey}`,
            'Content-Type': 'application/json',
          },
          body: JSON.stringify({ parts }),
        });
        const data = await response.json();
        if (data.success) return data;
      } catch {
        // A fresh HTTP upload below can recover from a lost WebSocket result.
      }
    }
    try {
      await fetch(`/api/upload/${uploadId}/abort`, {
        method: 'DELETE',
        headers: { 'Authorization': `Bearer ${apiKey}` },
      });
    } catch {
      // Ignore abort errors
    }
    throw failure;
  } finally {
    workerClients.forEach((c) => c.close());
    if (pendingProgressTimer) clearTimeout(pendingProgressTimer);
  }
}

async function uploadSmallFile(file, apiKey) {
  updateDetail(`${formatBytes(file.size)} / direct upload`);

  const formData = new FormData();
  formData.append('file', file);

  const response = await fetch('/api/upload', {
    method: 'POST',
    headers: {
      'Authorization': `Bearer ${apiKey}`,
    },
    body: formData,
  });

  updateProgress(100);

  const data = await response.json();
  if (!data.success) {
    throw new Error(data.error || 'Upload failed');
  }

  return data;
}

async function uploadLargeFile(file, apiKey) {
  updateStatus('Starting multipart upload...');

  const startResponse = await fetch('/api/upload/start', {
    method: 'POST',
    headers: {
      'Authorization': `Bearer ${apiKey}`,
      'Content-Type': 'application/json',
    },
    body: JSON.stringify({
      filename: file.name,
      contentType: file.type || 'application/octet-stream',
      size: file.size,
    }),
  });

  const startData = await startResponse.json();
  if (!startData.success) {
    throw new Error(startData.error || 'Failed to start upload');
  }

  const { uploadId } = startData;
  const partSize = Number.isFinite(startData.partSize) && startData.partSize > 0
    ? startData.partSize
    : DEFAULT_PART_SIZE;
  const totalParts = Math.ceil(file.size / partSize);
  updateDetail(`${formatBytes(file.size)} / ${totalParts} parts / ${formatBytes(partSize)} each`);
  const parts = new Array(totalParts);
  const partLoadedBytes = new Array(totalParts).fill(0);
  let completedParts = 0;

  let lastProgressUpdateAt = 0;
  let pendingProgressFrame = 0;

  const updateTotalProgressNow = () => {
    pendingProgressFrame = 0;
    lastProgressUpdateAt = Date.now();
    const uploadedBytes = partLoadedBytes.reduce((sum, loaded) => sum + loaded, 0);
    updateProgress(Math.round((uploadedBytes / file.size) * 100));
  };

  const updateTotalProgress = () => {
    const now = Date.now();
    if (now - lastProgressUpdateAt >= PROGRESS_UPDATE_INTERVAL_MS) {
      updateTotalProgressNow();
      return;
    }
    if (!pendingProgressFrame) {
      pendingProgressFrame = window.setTimeout(
        updateTotalProgressNow,
        PROGRESS_UPDATE_INTERVAL_MS - (now - lastProgressUpdateAt),
      );
    }
  };

  try {
    updateStatus(`Uploading parts... (0/${totalParts})`);

    let nextPartNumber = 1;
    const workerCount = Math.min(PART_CONCURRENCY, totalParts);

    const uploadWorker = async () => {
      while (nextPartNumber <= totalParts) {
        const partNumber = nextPartNumber++;
        const start = (partNumber - 1) * partSize;
        const end = Math.min(start + partSize, file.size);
        const chunk = file.slice(start, end);
        const partIndex = partNumber - 1;

        const partData = await uploadPartWithRetry(
          uploadId,
          partNumber,
          chunk,
          apiKey,
          (loaded) => {
            partLoadedBytes[partIndex] = loaded;
            updateTotalProgress();
          },
        );

        parts[partIndex] = {
          partNumber: partData.partNumber,
          etag: partData.etag,
        };
        partLoadedBytes[partIndex] = chunk.size;
        completedParts += 1;
        updateTotalProgress();
        updateStatus(`Uploading parts... (${completedParts}/${totalParts})`);
      }
    };

    await Promise.all(
      Array.from({ length: workerCount }, () => uploadWorker()),
    );

    if (parts.includes(undefined)) {
      throw new Error('Some parts failed to upload');
    }

    updateStatus('Completing upload...');

    const completeResponse = await fetch(`/api/upload/${uploadId}/complete`, {
      method: 'POST',
      headers: {
        'Authorization': `Bearer ${apiKey}`,
        'Content-Type': 'application/json',
      },
      body: JSON.stringify({ parts }),
    });

    const completeData = await completeResponse.json();
    if (!completeData.success) {
      throw new Error(completeData.error || 'Failed to complete upload');
    }

    return completeData;
  } catch (err) {
    try {
      await fetch(`/api/upload/${uploadId}/abort`, {
        method: 'DELETE',
        headers: {
          'Authorization': `Bearer ${apiKey}`,
        },
      });
    } catch {
      // Ignore abort errors
    }
    throw err;
  }
}

function uploadPartWithXhr(uploadId, partNumber, chunk, apiKey, onProgress) {
  return new Promise((resolve, reject) => {
    const xhr = new XMLHttpRequest();
    xhr.open('PUT', `/api/upload/${uploadId}/part/${partNumber}`);
    xhr.setRequestHeader('Authorization', `Bearer ${apiKey}`);
    xhr.responseType = 'json';

    xhr.upload.onprogress = (event) => {
      if (event.lengthComputable) {
        onProgress(event.loaded);
      }
    };

    xhr.onload = () => {
      const responseData = parseXhrJson(xhr);
      if (xhr.status < 200 || xhr.status >= 300) {
        reject(new Error(responseData.error || `Failed to upload part ${partNumber}`));
        return;
      }

      if (
        typeof responseData.partNumber !== 'number'
        || typeof responseData.etag !== 'string'
      ) {
        reject(new Error(`Invalid part response for part ${partNumber}`));
        return;
      }

      resolve({
        partNumber: responseData.partNumber,
        etag: responseData.etag,
      });
    };

    xhr.onerror = () => reject(new Error(`Network error on part ${partNumber}`));
    xhr.onabort = () => reject(new Error(`Upload aborted on part ${partNumber}`));
    xhr.send(chunk);
  });
}

async function uploadPartWithRetry(uploadId, partNumber, chunk, apiKey, onProgress) {
  let lastError = new Error(`Failed to upload part ${partNumber}`);

  for (let attempt = 0; attempt <= PART_MAX_RETRIES; attempt++) {
    try {
      onProgress(0);
      return await uploadPartWithXhr(
        uploadId,
        partNumber,
        chunk,
        apiKey,
        onProgress,
      );
    } catch (err) {
      lastError = err instanceof Error ? err : lastError;
      if (attempt === PART_MAX_RETRIES) {
        break;
      }

      const retryCount = attempt + 1;
      const waitMs = RETRY_BASE_DELAY_MS * (2 ** attempt);
      updateStatus(`Part ${partNumber} retry ${retryCount}/${PART_MAX_RETRIES}...`);
      await wait(waitMs);
    }
  }

  throw lastError;
}

function parseXhrJson(xhr) {
  if (xhr.response && typeof xhr.response === 'object') {
    return xhr.response;
  }

  if (!xhr.responseText) {
    return {};
  }

  try {
    return JSON.parse(xhr.responseText);
  } catch {
    return {};
  }
}

function wait(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

async function handleDelete() {
  const fileId = deleteFileIdInput.value.trim();
  const token = deleteTokenInputField.value.trim();

  deleteResult.hidden = true;
  deleteError.hidden = true;

  if (!fileId) {
    showDeleteError('Please enter a file ID');
    return;
  }

  if (!fileId.match(/^[0-9a-f]{16}$/i)) {
    showDeleteError('Invalid file ID format (should be 16 hex characters)');
    return;
  }

  if (!token) {
    showDeleteError('Please enter a delete token');
    return;
  }

  try {
    const response = await fetch(`/api/files/${fileId}`, {
      method: 'DELETE',
      headers: {
        'X-Delete-Token': token,
      },
    });
    const data = await response.json();

    if (!data.success) {
      throw new Error(data.error || 'Delete failed');
    }

    deleteResult.hidden = false;
    deleteFileIdInput.value = '';
    deleteTokenInputField.value = '';
  } catch (err) {
    showDeleteError(err.message || 'Delete failed');
  }
}

function showDeleteError(message) {
  deleteError.hidden = false;
  deleteErrorMessage.textContent = message;
}

function showProgress(files) {
  dropzone.hidden = true;
  progressSection.hidden = false;
  resultSection.hidden = true;
  errorSection.hidden = true;
  resultList.textContent = '';

  const count = Array.isArray(files) ? files.length : 1;
  fileName.textContent = count === 1 ? files[0].name : `${count} files queued`;
  updateProgress(0);
  updateStatus(`Uploading... max ${MAX_FILE_SIZE_LABEL}`);
  updateDetail('-');
}

function showFileProgress(file, index, total) {
  fileName.textContent = total === 1 ? file.name : `${index}/${total} ${file.name}`;
  updateProgress(0);
  updateStatus(`Uploading file ${index}/${total}`);
  updateDetail(`${formatBytes(file.size)} / pending`);
}

function updateProgress(percent) {
  progressPercent.textContent = `${percent}%`;
  progressFill.style.width = `${percent}%`;
}

function updateStatus(status) {
  progressStatus.textContent = status;
}

function updateDetail(detail) {
  progressDetail.textContent = detail;
}

function showResults(results, failures) {
  progressSection.hidden = true;
  resultSection.hidden = false;

  if (failures.length === 0) {
    resultTitle.textContent = `Upload Complete (${results.length})`;
  } else {
    resultTitle.textContent = `Upload Finished (${results.length} ok / ${failures.length} failed)`;
  }

  resultList.textContent = '';
  results.forEach(result => resultList.appendChild(createResultItem(result)));
  failures.forEach(failure => resultList.appendChild(createFailureItem(failure)));
}

function createResultItem(result) {
  const item = document.createElement('div');
  item.className = 'upload-result-item';

  const title = document.createElement('div');
  title.className = 'upload-result-title';
  title.textContent = `${result.fileName} (${formatBytes(result.size)})`;
  item.appendChild(title);

  item.appendChild(createCopyField('CDN URL', result.cdnUrl));
  item.appendChild(createCopyField('Delete Token', result.deleteToken));
  return item;
}

function createFailureItem(failure) {
  const item = document.createElement('div');
  item.className = 'upload-result-item upload-result-error';

  const title = document.createElement('div');
  title.className = 'upload-result-title';
  title.textContent = `${failure.fileName} (${formatBytes(failure.size)})`;
  item.appendChild(title);

  const message = document.createElement('p');
  message.className = 'error-message';
  message.textContent = failure.error;
  item.appendChild(message);
  return item;
}

function createCopyField(labelText, value) {
  const wrapper = document.createElement('div');
  wrapper.className = 'result-item';

  const label = document.createElement('label');
  label.textContent = labelText;
  wrapper.appendChild(label);

  const field = document.createElement('div');
  field.className = 'copy-field';

  const input = document.createElement('input');
  input.type = 'text';
  input.readOnly = true;
  input.value = value || '';
  field.appendChild(input);

  const button = document.createElement('button');
  button.type = 'button';
  button.className = 'btn btn-copy';
  button.dataset.copyValue = value || '';
  button.textContent = 'Copy';
  field.appendChild(button);

  wrapper.appendChild(field);
  return wrapper;
}

function formatBytes(bytes) {
  if (!Number.isFinite(bytes) || bytes <= 0) return '0B';
  const units = ['B', 'KiB', 'MiB', 'GiB', 'TiB'];
  let value = bytes;
  let unitIndex = 0;
  while (value >= 1024 && unitIndex < units.length - 1) {
    value /= 1024;
    unitIndex += 1;
  }
  const digits = value >= 10 || unitIndex === 0 ? 0 : 1;
  return `${value.toFixed(digits)}${units[unitIndex]}`;
}

function showError(message) {
  dropzone.hidden = true;
  progressSection.hidden = true;
  resultSection.hidden = true;
  errorSection.hidden = false;

  errorMessage.textContent = message;
}

function resetUI() {
  dropzone.hidden = false;
  progressSection.hidden = true;
  resultSection.hidden = true;
  errorSection.hidden = true;

  fileInput.value = '';
  resultList.textContent = '';
  updateProgress(0);
  updateDetail('-');
}
