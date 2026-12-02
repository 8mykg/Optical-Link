/**
 * Calculation.js - ヘッダー拡張版
 */
const Calculation = {
    config: {
        gridSize: 2,         // N x N
        chunkSize: 20,       // 1コマあたりの文字数
        protocol: 'qr'       // 'qr' または 'apriltag'
    },

    receiverState: {
        chunks: {},
        totalExpected: null,
        detectedProtocol: null,
        detectedGridSize: null
    },

    sessionState: {
        id: null,
        startedAt: null,
        lastHandshake: null,
        lastAck: null
    },

    senderState: {
        sessionId: null,
        packets: [],
        retryQueue: []
    },

    createSession(sessionId = null) {
        const generatedId = sessionId || `session-${Date.now()}-${Math.random().toString(16).slice(2, 8)}`;
        this.sessionState.id = generatedId;
        this.sessionState.startedAt = Date.now();
        return generatedId;
    },

    attachHandshake(handshake) {
        if (!handshake) return null;
        this.sessionState.id = handshake.sessionId || this.sessionState.id;
        this.sessionState.startedAt = this.sessionState.startedAt || Date.now();
        this.sessionState.lastHandshake = {
            ...handshake,
            receivedAt: Date.now()
        };
        return this.sessionState.lastHandshake;
    },

    recordAck(sessionId, chunkIdx, status = 'ok') {
        const normalizedIdx = chunkIdx === null || chunkIdx === undefined || chunkIdx === ''
            ? null
            : (Number.isFinite(Number(chunkIdx)) ? Number(chunkIdx) : null);
        const normalizedStatus = String(status || 'ok').toLowerCase();
        const entry = {
            sessionId: sessionId || this.sessionState.id,
            chunkIdx: normalizedIdx,
            status: normalizedStatus,
            receivedAt: Date.now()
        };
        this.sessionState.lastAck = entry;

        if (normalizedIdx !== null && normalizedIdx >= 1) {
            if (normalizedStatus === 'missing') {
                this.queueRetryChunk(normalizedIdx);
            } else if (normalizedStatus === 'ok') {
                this.removeRetryChunk(normalizedIdx);
            }
        }

        return entry;
    },

    queueRetryChunk(chunkIdx) {
        const retryIndex = Number(chunkIdx);
        if (!Number.isInteger(retryIndex) || retryIndex < 1) return this.senderState.retryQueue;
        if (this.senderState.packets.length > 0 && retryIndex > this.senderState.packets.length) {
            return this.senderState.retryQueue;
        }
        if (!this.senderState.retryQueue.includes(retryIndex)) {
            this.senderState.retryQueue.push(retryIndex);
        }
        return this.senderState.retryQueue;
    },

    removeRetryChunk(chunkIdx) {
        const targetIndex = Number(chunkIdx);
        if (!Number.isInteger(targetIndex)) return this.senderState.retryQueue;
        this.senderState.retryQueue = this.senderState.retryQueue.filter(idx => idx !== targetIndex);
        return this.senderState.retryQueue;
    },

    buildHandshakePacket(sessionId = this.sessionState.id, protocol = this.config.protocol, gridSize = this.config.gridSize) {
        const session = sessionId || this.createSession();
        return `HELLO|${session}|${String(protocol).toUpperCase()}|${gridSize}x${gridSize}`;
    },

    parseHandshakePacket(rawHeader) {
        const parts = String(rawHeader || '').split('|');
        if (parts.length < 4 || parts[0] !== 'HELLO') return null;

        return {
            type: 'HELLO',
            sessionId: parts[1],
            protocol: parts[2],
            gridSize: parts[3],
            accepted: true
        };
    },

    buildAckPacket(sessionId = this.sessionState.id, chunkIdx, status = 'ok') {
        const session = sessionId || this.createSession();
        return `ACK|${session}|${chunkIdx}|${status}`;
    },

    parseAckPacket(rawHeader) {
        const parts = String(rawHeader || '').split('|');
        if (parts.length < 4 || parts[0] !== 'ACK') return null;

        const chunkIdx = Number(parts[2]);

        return {
            type: 'ACK',
            sessionId: parts[1],
            chunkIdx: Number.isFinite(chunkIdx) ? chunkIdx : null,
            status: parts[3] || 'ok'
        };
    },

    getSessionContext() {
        const reply = this.getRetryStatus();
        const progress = this.getProgressSummary();

        return {
            sessionId: this.sessionState.id,
            startedAt: this.sessionState.startedAt,
            lastHandshake: this.sessionState.lastHandshake,
            lastAck: this.sessionState.lastAck,
            totalChunks: progress.totalChunks,
            receivedCount: progress.receivedCount,
            retryQueue: reply.retryQueue,
            nextRetryIndex: reply.nextRetryIndex,
            isReady: progress.totalChunks > 0 && progress.missingCount === 0,
            isRetryRequired: reply.retryQueue.length > 0,
            timeoutMs: this.scheduleRetry().timeoutMs
        };
    },

    getSenderContext() {
        return {
            sessionId: this.senderState.sessionId,
            packetsTotal: this.senderState.packets.length,
            retryQueue: [...this.senderState.retryQueue],
            nextRetryChunk: this.senderState.retryQueue[0] ?? null,
            isWaitingRetry: this.senderState.retryQueue.length > 0
        };
    },

    checksumFor(payload) {
        let hash = 2166136261;
        for (let i = 0; i < payload.length; i++) {
            hash ^= payload.charCodeAt(i);
            hash = Math.imul(hash, 16777619);
        }
        return (hash >>> 0).toString(16).padStart(8, '0');
    },

    escapePayload(payload) {
        return encodeURIComponent(String(payload));
    },

    unescapePayload(payload) {
        try {
            return decodeURIComponent(String(payload));
        } catch (error) {
            return String(payload);
        }
    },

    validateChecksum(payload, checksum) {
        if (!checksum) return true;
        if (typeof checksum !== 'string') return false;
        return checksum.toLowerCase() === this.checksumFor(payload).toLowerCase();
    },

    preparePackets(rawData) {
        if (rawData === null || rawData === undefined) return [];

        const text = String(rawData);
        if (text.length === 0) return [];

        const chunkSize = Math.max(1, Math.floor(Number(this.config.chunkSize) || 20));
        const gridSize = Math.max(1, Math.min(4, Math.floor(Number(this.config.gridSize) || 2)));
        const chars = Array.from(text);
        const totalChunks = Math.ceil(chars.length / chunkSize);
        const packets = [];
        const protoFlag = String(this.config.protocol || 'qr').toUpperCase();
        const gridFlag = `${gridSize}x${gridSize}`;

        for (let i = 0; i < totalChunks; i++) {
            const start = i * chunkSize;
            const payload = chars.slice(start, start + chunkSize).join('');
            const encodedPayload = this.escapePayload(payload);
            const checksum = this.checksumFor(encodedPayload);

            const header = `${protoFlag}|${gridFlag}|${i + 1}/${totalChunks}|${encodedPayload}|${checksum}`;

            packets.push({
                chunkIdx: i + 1,
                totalChunks: totalChunks,
                protocol: protoFlag,
                gridSize: gridFlag,
                headerText: header,
                payload: payload,
                checksum: checksum,
                encodedPayload: encodedPayload
            });
        }

        return packets;
    },

    processReceivedPacket(rawHeader) {
        // 例: "QR|2x2|1/3|Hello%20World|A1B2C3D4" のパース
        if (typeof rawHeader !== 'string') return null;

        const parts = rawHeader.split('|');
        if (parts.length < 4) return null;

        const protocol = parts[0].trim();
        const gridSizeStr = parts[1].trim();
        const progressStr = parts[2].trim();
        if (!protocol || !gridSizeStr) return null;

        let maybeChecksum = null;
        let encodedPayload = '';

        if (parts.length >= 5) {
            const candidateChecksum = parts[parts.length - 1];
            if (!/^[0-9a-fA-F]{8}$/.test(candidateChecksum)) {
                return null;
            }
            maybeChecksum = candidateChecksum;
            encodedPayload = parts.slice(3, -1).join('|');
        } else {
            // 4フィールドの旧形式（チェックサムなし）互換
            encodedPayload = parts[3];
        }

        if (maybeChecksum && !this.validateChecksum(encodedPayload, maybeChecksum)) {
            return null;
        }

        const payload = this.unescapePayload(encodedPayload);

        const match = progressStr.match(/^(\d+)\/(\d+)$/);
        if (!match) return null;

        const currentIdx = parseInt(match[1], 10);
        const totalChunks = parseInt(match[2], 10);

        if (!Number.isInteger(currentIdx) || !Number.isInteger(totalChunks) || totalChunks < 1 || currentIdx < 1 || currentIdx > totalChunks) {
            return null;
        }

        if (this.receiverState.totalExpected !== null && this.receiverState.totalExpected !== totalChunks) {
            return null;
        }

        this.receiverState.totalExpected = totalChunks;
        this.receiverState.detectedProtocol = protocol;
        this.receiverState.detectedGridSize = gridSizeStr;

        const hasExisting = Object.prototype.hasOwnProperty.call(this.receiverState.chunks, currentIdx);
        if (!hasExisting) {
            this.receiverState.chunks[currentIdx] = payload;

            const currentCount = Object.keys(this.receiverState.chunks).length;
            const isComplete = currentCount === totalChunks;

            return {
                isNew: true,
                protocol: protocol,
                gridSize: gridSizeStr,
                currentIdx: currentIdx,
                totalChunks: totalChunks,
                receivedCount: currentCount,
                payload: payload,
                checksum: maybeChecksum,
                isComplete: isComplete,
                assembledData: isComplete ? this.assembleData() : null
            };
        }

        if (this.receiverState.chunks[currentIdx] === payload) {
            return { isNew: false, reason: 'duplicate', currentIdx: currentIdx };
        }

        return { isNew: false, reason: 'conflict', currentIdx: currentIdx };
    },

    assembleData() {
        if (!this.receiverState.totalExpected) return "";
        let result = "";
        for (let i = 1; i <= this.receiverState.totalExpected; i++) {
            if (Object.prototype.hasOwnProperty.call(this.receiverState.chunks, i)) {
                result += this.receiverState.chunks[i];
            }
        }
        return result;
    },

    getProgressSummary() {
        const totalChunks = this.receiverState.totalExpected || 0;
        const receivedCount = Object.keys(this.receiverState.chunks).length;
        const missingIndexes = [];

        for (let i = 1; i <= totalChunks; i++) {
            if (!Object.prototype.hasOwnProperty.call(this.receiverState.chunks, i)) {
                missingIndexes.push(i);
            }
        }

        return {
            totalChunks: totalChunks,
            receivedCount: receivedCount,
            missingCount: missingIndexes.length,
            missingIndexes: missingIndexes,
            hasMissing: missingIndexes.length > 0
        };
    },

    buildRetryQueue() {
        const summary = this.getProgressSummary();
        return summary.missingIndexes;
    },

    getRetryStatus() {
        const retryQueue = this.buildRetryQueue();
        const nextRetryIndex = retryQueue[0] ?? null;
        const nextRetryChunk = nextRetryIndex !== null
            ? (this.senderState.packets[nextRetryIndex - 1] ?? null)
            : null;
        return {
            isRetryRequired: retryQueue.length > 0,
            retryQueue: retryQueue,
            nextRetryIndex: nextRetryIndex,
            nextRetryChunk: nextRetryChunk
        };
    },

    scheduleRetry() {
        const retryStatus = this.getRetryStatus();
        const enabled = retryStatus.isRetryRequired;
        const timeoutMs = enabled ? 1500 : 0;

        return {
            enabled: enabled,
            retryQueue: retryStatus.retryQueue,
            nextRetryIndex: retryStatus.nextRetryIndex,
            timeoutMs: timeoutMs,
            scheduledAt: Date.now()
        };
    },

    resetReceiver() {
        this.receiverState.chunks = {};
        this.receiverState.totalExpected = null;
        this.receiverState.detectedProtocol = null;
        this.receiverState.detectedGridSize = null;
    },

    resetSender() {
        this.senderState = {
            sessionId: null,
            packets: [],
            retryQueue: []
        };
    },

    resetSession() {
        this.sessionState = {
            id: null,
            startedAt: null,
            lastHandshake: null,
            lastAck: null
        };
    }
};

if (typeof module !== 'undefined' && module.exports) {
    module.exports = Calculation;
}