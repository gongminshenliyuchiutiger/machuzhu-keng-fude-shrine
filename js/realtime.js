// 雙通道即時互動連線模組（多節點備援、心跳保活、ACK 重傳）
window.RealtimeSync = (() => {
  const NOSTR_CDNS = [
    'https://cdn.jsdelivr.net/npm/trystero@0.27.0/+esm',
    'https://esm.run/trystero@0.27.0'
  ];
  const MQTT_CDNS = [
    'https://cdn.jsdelivr.net/npm/@trystero-p2p/mqtt@0.27.0/+esm',
    'https://esm.run/@trystero-p2p/mqtt@0.27.0'
  ];

  const APP_ID_NOSTR = 'mazhukeng.fude.nostr.v1';
  const APP_ID_MQTT = 'mazhukeng.fude.mqtt.v1';

  const HEARTBEAT_INTERVAL_MS = 4500;
  const FALLBACK_DELAY_MS = 1200;
  const ACK_TIMEOUT_MS = 2500;
  const MAX_RETRY_COUNT = 3;

  let nostrLibPromise = null;
  let mqttLibPromise = null;

  async function importWithFallback(urls) {
    let lastError = null;
    for (const url of urls) {
      try {
        return await import(url);
      } catch (err) {
        lastError = err;
      }
    }
    throw lastError || new Error('無法載入即時連線模組');
  }

  function getNostrLib() {
    if (!nostrLibPromise) {
      nostrLibPromise = importWithFallback(NOSTR_CDNS);
    }
    return nostrLibPromise;
  }

  function getMqttLib() {
    if (!mqttLibPromise) {
      mqttLibPromise = importWithFallback(MQTT_CDNS);
    }
    return mqttLibPromise;
  }

  // 定點／廣播傳送防護，避免目標斷線產生未捕捉 Promise 錯誤
  function safeSend(sendFn, payload, targetPeerId) {
    if (typeof sendFn !== 'function') return;
    try {
      const res = targetPeerId !== undefined ? sendFn(payload, targetPeerId) : sendFn(payload);
      if (res && typeof res.catch === 'function') {
        res.catch(() => {});
      }
    } catch (_) {
      // 忽略單次傳送異常
    }
  }

  // ===== 主控端（老師大屏）管理器 =====
  function createHostManager(options) {
    const {
      getRoomId,
      getStateSnapshot,
      onReceiveWish,
      onPeerCountChange,
      onPeerHello
    } = options;

    const channels = {
      nostr: null,
      mqtt: null
    };
    const activePeers = new Map(); // key: `${chName}:${peerId}` -> { peerId, chName, participantId, name }
    const processedMsgIds = new Set();
    let seqCounter = 0;
    let disposed = false;

    function notifyPeerCount() {
      if (typeof onPeerCountChange === 'function') {
        onPeerCountChange(activePeers.size);
      }
    }

    async function leaveChannel(chName) {
      const ch = channels[chName];
      channels[chName] = null;
      if (ch && ch.room) {
        try {
          await ch.room.leave();
        } catch (_) {
          // 忽略離開房間錯誤
        }
      }
      for (const key of Array.from(activePeers.keys())) {
        if (key.startsWith(`${chName}:`)) {
          activePeers.delete(key);
        }
      }
      notifyPeerCount();
    }

    async function startChannel(chName, roomId) {
      await leaveChannel(chName);
      if (disposed) return;

      const lib = chName === 'nostr' ? await getNostrLib() : await getMqttLib();
      const appId = chName === 'nostr' ? APP_ID_NOSTR : APP_ID_MQTT;
      const room = lib.joinRoom({ appId, identity: 'none' }, roomId);

      // Action 名稱嚴格限制 <= 12 bytes
      const [sendSync] = room.makeAction('sync');
      const [, onHello] = room.makeAction('hello');
      const [, onWish] = room.makeAction('wish');
      const [sendAck] = room.makeAction('ack');
      const [, onPing] = room.makeAction('ping');
      const [sendPong] = room.makeAction('pong');

      const chObj = {
        name: chName,
        room,
        sendSync,
        sendAck,
        sendPong
      };
      channels[chName] = chObj;

      room.onPeerJoin((peerId) => {
        activePeers.set(`${chName}:${peerId}`, {
          peerId,
          chName,
          participantId: '',
          name: ''
        });
        notifyPeerCount();
        // 主動推送最新狀態給新加入者
        const snap = getStateSnapshot();
        safeSend(sendSync, { version: snap.version, state: snap, seq: ++seqCounter }, peerId);
      });

      room.onPeerLeave((peerId) => {
        activePeers.delete(`${chName}:${peerId}`);
        notifyPeerCount();
      });

      onHello((data, peerId) => {
        const key = `${chName}:${peerId}`;
        const existing = activePeers.get(key) || { peerId, chName };
        existing.participantId = data && data.participantId ? String(data.participantId) : '';
        existing.name = data && data.name ? String(data.name) : '';
        activePeers.set(key, existing);
        notifyPeerCount();

        if (typeof onPeerHello === 'function') {
          onPeerHello(existing);
        }

        const snap = getStateSnapshot();
        safeSend(sendSync, { version: snap.version, state: snap, seq: ++seqCounter }, peerId);
      });

      onPing((data, peerId) => {
        const snap = getStateSnapshot();
        const clientVersion = data && typeof data.clientVersion === 'number' ? data.clientVersion : -1;
        if (clientVersion !== snap.version) {
          safeSend(sendPong, { version: snap.version, state: snap }, peerId);
        } else {
          safeSend(sendPong, { version: snap.version }, peerId);
        }
      });

      onWish((data, peerId) => {
        if (!data || !data.msgId) return;
        const msgId = String(data.msgId);
        const isDuplicate = processedMsgIds.has(msgId);

        let result = { slotIndex: -1, version: getStateSnapshot().version };
        if (!isDuplicate) {
          processedMsgIds.add(msgId);
          if (typeof onReceiveWish === 'function') {
            result = onReceiveWish(data) || result;
          }
        }

        // 回傳 ACK 給該參與者
        safeSend(sendAck, {
          msgId,
          slotIndex: result.slotIndex,
          version: result.version,
          duplicate: isDuplicate
        }, peerId);

        // 若為新許願，立即向所有通道廣播最新狀態
        if (!isDuplicate) {
          broadcastState();
        }
      });
    }

    function broadcastState() {
      const snap = getStateSnapshot();
      const payload = { version: snap.version, state: snap, seq: ++seqCounter };
      if (channels.nostr) {
        safeSend(channels.nostr.sendSync, payload);
      }
      if (channels.mqtt) {
        safeSend(channels.mqtt.sendSync, payload);
      }
    }

    async function start() {
      const roomId = getRoomId();
      await Promise.allSettled([
        startChannel('nostr', roomId),
        startChannel('mqtt', roomId)
      ]);
    }

    async function restartWithNewRoom() {
      const roomId = getRoomId();
      activePeers.clear();
      notifyPeerCount();
      await start();
      return roomId;
    }

    async function destroy() {
      disposed = true;
      await Promise.allSettled([
        leaveChannel('nostr'),
        leaveChannel('mqtt')
      ]);
    }

    return {
      start,
      restartWithNewRoom,
      broadcastState,
      getPeerCount: () => activePeers.size,
      markMsgProcessed: (msgId) => { if (msgId) processedMsgIds.add(String(msgId)); },
      destroy
    };
  }

  // ===== 參與者端（學生手機）管理器 =====
  function createParticipantManager(options) {
    const {
      roomId,
      getIdentity,
      getClientVersion,
      onStatusChange,
      onSyncState,
      onWishAck,
      onWishFailed
    } = options;

    const channels = {
      nostr: null,
      mqtt: null
    };

    let lockedChannel = null; // 'nostr' | 'mqtt' | null
    let fallbackTimer = null;
    let heartbeatTimer = null;
    let connectSeq = 0;
    let disposed = false;
    let currentStatus = 'connecting'; // 'connecting' | 'connected' | 'error'

    // 可靠傳送佇列：msgId -> { payload, retries, timer }
    const pendingAckMap = new Map();

    function setStatus(status, text) {
      currentStatus = status;
      if (typeof onStatusChange === 'function') {
        onStatusChange(status, text);
      }
    }

    async function leaveChannel(chName) {
      const ch = channels[chName];
      channels[chName] = null;
      if (ch && ch.room) {
        try {
          await ch.room.leave();
        } catch (_) {
          // 忽略離開錯誤
        }
      }
    }

    function sendHelloOnChannel(ch) {
      if (!ch) return;
      const ident = getIdentity();
      safeSend(ch.sendHello, {
        participantId: ident.participantId,
        name: ident.name,
        clientVersion: getClientVersion()
      });
    }

    function getActiveSendWish() {
      if (lockedChannel && channels[lockedChannel]) {
        return channels[lockedChannel].sendWish;
      }
      if (channels.nostr) return channels.nostr.sendWish;
      if (channels.mqtt) return channels.mqtt.sendWish;
      return null;
    }

    function handleIncomingSync(chName, data) {
      if (!data || !data.state) return;

      // 通道擇優收斂：率先收到同步的一方鎖定為主通道並關閉另一條
      if (!lockedChannel) {
        lockedChannel = chName;
        if (fallbackTimer) {
          clearTimeout(fallbackTimer);
          fallbackTimer = null;
        }
        const other = chName === 'nostr' ? 'mqtt' : 'nostr';
        leaveChannel(other);
      }

      setStatus('connected', '已連線至大屏');
      if (typeof onSyncState === 'function') {
        onSyncState(data.state, data.version);
      }
    }

    async function openChannel(chName, mySeq) {
      await leaveChannel(chName);
      if (disposed || mySeq !== connectSeq) return;

      try {
        const lib = chName === 'nostr' ? await getNostrLib() : await getMqttLib();
        if (disposed || mySeq !== connectSeq) return;

        const appId = chName === 'nostr' ? APP_ID_NOSTR : APP_ID_MQTT;
        const room = lib.joinRoom({ appId, identity: 'none' }, roomId);

        const [, onSync] = room.makeAction('sync');
        const [sendHello] = room.makeAction('hello');
        const [sendWish] = room.makeAction('wish');
        const [, onAck] = room.makeAction('ack');
        const [sendPing] = room.makeAction('ping');
        const [, onPong] = room.makeAction('pong');

        const chObj = {
          name: chName,
          room,
          sendHello,
          sendWish,
          sendPing
        };
        channels[chName] = chObj;

        room.onPeerJoin(() => {
          sendHelloOnChannel(chObj);
        });

        onSync((data) => {
          handleIncomingSync(chName, data);
        });

        onAck((data) => {
          if (!data || !data.msgId) return;
          const msgId = String(data.msgId);
          const entry = pendingAckMap.get(msgId);
          if (entry) {
            clearTimeout(entry.timer);
            pendingAckMap.delete(msgId);
          }
          if (typeof onWishAck === 'function') {
            onWishAck(data);
          }
        });

        onPong((data) => {
          setStatus('connected', '已連線至大屏');
          if (data && data.state && typeof onSyncState === 'function') {
            onSyncState(data.state, data.version);
          }
        });

        // 立即發送一次 hello
        sendHelloOnChannel(chObj);
      } catch (err) {
        if (chName === 'mqtt' && !channels.nostr && !lockedChannel) {
          setStatus('error', '連線異常，請點擊重連');
        }
      }
    }

    async function connect() {
      if (disposed) return;
      connectSeq += 1;
      const mySeq = connectSeq;

      lockedChannel = null;
      if (fallbackTimer) {
        clearTimeout(fallbackTimer);
        fallbackTimer = null;
      }

      setStatus('connecting', '正在連線至大屏...');
      await Promise.allSettled([
        leaveChannel('nostr'),
        leaveChannel('mqtt')
      ]);

      if (disposed || mySeq !== connectSeq) return;

      // 先連主通道
      openChannel('nostr', mySeq);

      // 1.2 秒未收到同步則平行開啟備援通道
      fallbackTimer = setTimeout(() => {
        if (!lockedChannel && !disposed && mySeq === connectSeq) {
          openChannel('mqtt', mySeq);
        }
      }, FALLBACK_DELAY_MS);
    }

    function sendPingNow() {
      const ch = (lockedChannel && channels[lockedChannel]) || channels.nostr || channels.mqtt;
      if (!ch) return;
      const ident = getIdentity();
      safeSend(ch.sendPing, {
        participantId: ident.participantId,
        clientVersion: getClientVersion()
      });
    }

    function startHeartbeat() {
      if (heartbeatTimer) clearInterval(heartbeatTimer);
      heartbeatTimer = setInterval(() => {
        if (disposed || document.hidden) return;
        sendPingNow();
      }, HEARTBEAT_INTERVAL_MS);
    }

    function scheduleRetry(msgId) {
      const entry = pendingAckMap.get(msgId);
      if (!entry) return;

      entry.timer = setTimeout(async () => {
        const current = pendingAckMap.get(msgId);
        if (!current) return;

        if (current.retries >= MAX_RETRY_COUNT) {
          pendingAckMap.delete(msgId);
          setStatus('error', '傳送逾時，請檢查網路並重連');
          if (typeof onWishFailed === 'function') {
            onWishFailed(msgId, current.payload);
          }
          return;
        }

        current.retries += 1;
        setStatus('connecting', `正在自動重送 (${current.retries}/${MAX_RETRY_COUNT})...`);
        await connect();

        // 等連線建立後重送
        setTimeout(() => {
          const stillPending = pendingAckMap.get(msgId);
          if (!stillPending) return;
          const sendFn = getActiveSendWish();
          if (sendFn) {
            safeSend(sendFn, stillPending.payload);
          }
          scheduleRetry(msgId);
        }, 900);
      }, ACK_TIMEOUT_MS);
    }

    function submitWish(wishText) {
      const ident = getIdentity();
      const msgId = `w_${Date.now().toString(36)}_${Math.random().toString(36).slice(2, 7)}`;
      const payload = {
        msgId,
        participantId: ident.participantId,
        name: ident.name,
        wishText,
        timestamp: Date.now()
      };

      pendingAckMap.set(msgId, {
        payload,
        retries: 0,
        timer: null
      });

      const sendFn = getActiveSendWish();
      if (sendFn) {
        safeSend(sendFn, payload);
      }
      scheduleRetry(msgId);
      return msgId;
    }

    function handleVisibilityOrOnline() {
      if (disposed) return;
      if (document.hidden) return;
      if (!channels.nostr && !channels.mqtt) {
        connect();
      } else {
        sendPingNow();
      }
    }

    document.addEventListener('visibilitychange', handleVisibilityOrOnline);
    window.addEventListener('online', handleVisibilityOrOnline);

    startHeartbeat();

    return {
      connect,
      reconnect: connect,
      submitWish,
      notifyIdentityChanged: () => {
        const ch = (lockedChannel && channels[lockedChannel]) || channels.nostr || channels.mqtt;
        sendHelloOnChannel(ch);
      },
      getStatus: () => currentStatus,
      destroy: async () => {
        disposed = true;
        if (fallbackTimer) clearTimeout(fallbackTimer);
        if (heartbeatTimer) clearInterval(heartbeatTimer);
        document.removeEventListener('visibilitychange', handleVisibilityOrOnline);
        window.removeEventListener('online', handleVisibilityOrOnline);
        for (const entry of pendingAckMap.values()) {
          if (entry.timer) clearTimeout(entry.timer);
        }
        pendingAckMap.clear();
        await Promise.allSettled([
          leaveChannel('nostr'),
          leaveChannel('mqtt')
        ]);
      }
    };
  }

  return {
    createHostManager,
    createParticipantManager
  };
})();
