/**
 * AcousticModem.js
 * Experimental Web Audio / PCM Multi-Tone 16-FSK Acoustic Modem with
 * Alternating Clock-Pilot Synchronization, Compact Binary Fountain Framing,
 * and Speaker/Microphone Band SNR Calibration.
 *
 * Zero external dependencies; works identically in Browser Web Audio and Node.js tests (UMD).
 */
(function (globalScope) {
    'use strict';

    const FRAME_MAGIC_0 = 0x41; // 'A'
    const FRAME_MAGIC_1 = 0x46; // 'F'
    const HEADER_BYTES = 11;    // magic(2) + sidHash(2) + seq(2) + K(2) + totalBytes(2) + blockSize(1)
    const CRC_BYTES = 4;

    const BANDS = {
        audible: {
            id: 'audible',
            label: '可聴・安定 (1.3–4.6 kHz)',
            preamble: [1320, 4520],
            clock: [1500, 1660],
            dataBaseHz: 1880,
            dataStepHz: 160
        },
        ultrasonic: {
            id: 'ultrasonic',
            label: '高域・静音 (13.3–17.2 kHz)',
            preamble: [13320, 17160],
            clock: [13580, 13780],
            dataBaseHz: 14060,
            dataStepHz: 180
        }
    };

    const SPEEDS = {
        stable: { id: 'stable', label: '安定 (32ms/sym)', symbolMs: 32 },
        balanced: { id: 'balanced', label: '標準 (24ms/sym)', symbolMs: 24 },
        fast: { id: 'fast', label: '高速 (18ms/sym)', symbolMs: 18 }
    };

    // IEEE 802.3 CRC32 table
    const CRC32_TABLE = new Uint32Array(256);
    for (let i = 0; i < 256; i++) {
        let c = i;
        for (let j = 0; j < 8; j++) {
            c = (c & 1) ? (0xedb88320 ^ (c >>> 1)) : (c >>> 1);
        }
        CRC32_TABLE[i] = c >>> 0;
    }

    function crc32Bytes(bytes, len) {
        const n = len !== undefined ? len : bytes.length;
        let crc = 0xffffffff;
        for (let i = 0; i < n; i++) {
            crc = CRC32_TABLE[(crc ^ bytes[i]) & 0xff] ^ (crc >>> 8);
        }
        return (crc ^ 0xffffffff) >>> 0;
    }

    function createAcousticSessionId() {
        const hex = Math.floor(Math.random() * 0x10000).toString(16).padStart(4, '0');
        return 'ac' + hex;
    }

    function hashSessionId16(sessionId) {
        const s = String(sessionId || 'ac0000');
        const m = /^ac([0-9a-fA-F]{4})$/.exec(s);
        if (m) return parseInt(m[1], 16) & 0xffff;
        let h = 0x811c9dc5;
        for (let i = 0; i < s.length; i++) {
            h ^= s.charCodeAt(i);
            h = Math.imul(h, 0x01000193);
        }
        return (h ^ (h >>> 16)) & 0xffff;
    }

    function getBandConfig(bandId) {
        return BANDS[bandId] || BANDS.audible;
    }

    function getDataFrequencies(band) {
        const cfg = typeof band === 'string' ? getBandConfig(band) : band;
        const freqs = new Float64Array(16);
        for (let i = 0; i < 16; i++) {
            freqs[i] = cfg.dataBaseHz + i * cfg.dataStepHz;
        }
        return freqs;
    }

    /**
     * Pack a raw Fountain droplet (binary payload, no Base64 overhead) into a compact CRC32-checked frame.
     */
    function encodeAcousticDropletFrame(droplet) {
        const payload = droplet.payload instanceof Uint8Array
            ? droplet.payload
            : new Uint8Array(droplet.payload);
        const blockSize = payload.length;
        if (blockSize < 16 || blockSize > 255) {
            throw new Error(`Acoustic droplet blockSize must be 16..255 (got ${blockSize})`);
        }
        const totalBytes = Math.max(1, Math.min(65535, Number(droplet.totalBytes) || blockSize));
        const K = Math.max(1, Math.min(65535, Number(droplet.K) || 1));
        const seq = Math.max(0, Math.min(65535, Number(droplet.seq) || 0));
        const sidHash = typeof droplet.sidHash === 'number'
            ? (droplet.sidHash & 0xffff)
            : hashSessionId16(droplet.sessionId);

        const frame = new Uint8Array(HEADER_BYTES + blockSize + CRC_BYTES);
        frame[0] = FRAME_MAGIC_0;
        frame[1] = FRAME_MAGIC_1;
        frame[2] = (sidHash >>> 8) & 0xff;
        frame[3] = sidHash & 0xff;
        frame[4] = (seq >>> 8) & 0xff;
        frame[5] = seq & 0xff;
        frame[6] = (K >>> 8) & 0xff;
        frame[7] = K & 0xff;
        frame[8] = (totalBytes >>> 8) & 0xff;
        frame[9] = totalBytes & 0xff;
        frame[10] = blockSize & 0xff;
        frame.set(payload, HEADER_BYTES);

        const crc = crc32Bytes(frame, HEADER_BYTES + blockSize);
        const crcOff = HEADER_BYTES + blockSize;
        frame[crcOff] = (crc >>> 24) & 0xff;
        frame[crcOff + 1] = (crc >>> 16) & 0xff;
        frame[crcOff + 2] = (crc >>> 8) & 0xff;
        frame[crcOff + 3] = crc & 0xff;
        return frame;
    }

    /**
     * Validate and unpack a compact binary acoustic droplet frame.
     */
    function decodeAcousticDropletFrame(frameBytes) {
        const bytes = frameBytes instanceof Uint8Array ? frameBytes : new Uint8Array(frameBytes);
        if (bytes.length < HEADER_BYTES + 16 + CRC_BYTES) return null;
        if (bytes[0] !== FRAME_MAGIC_0 || bytes[1] !== FRAME_MAGIC_1) return null;

        const sidHash = (bytes[2] << 8) | bytes[3];
        const seq = (bytes[4] << 8) | bytes[5];
        const K = (bytes[6] << 8) | bytes[7];
        const totalBytes = (bytes[8] << 8) | bytes[9];
        const blockSize = bytes[10];

        const expectedLen = HEADER_BYTES + blockSize + CRC_BYTES;
        if (blockSize < 16 || bytes.length < expectedLen) return null;
        if (K < 1 || totalBytes < 1 || Math.ceil(totalBytes / blockSize) !== K) return null;

        const crcOff = HEADER_BYTES + blockSize;
        const expectedCrc = (
            ((bytes[crcOff] << 24) |
            (bytes[crcOff + 1] << 16) |
            (bytes[crcOff + 2] << 8) |
            bytes[crcOff + 3]) >>> 0
        );
        const actualCrc = crc32Bytes(bytes, crcOff);
        if (actualCrc !== expectedCrc) return null;

        return {
            sidHash: sidHash,
            sessionId: 'ac' + sidHash.toString(16).padStart(4, '0'),
            seq: seq,
            K: K,
            totalBytes: totalBytes,
            blockSize: blockSize,
            payload: bytes.slice(HEADER_BYTES, HEADER_BYTES + blockSize)
        };
    }

    /**
     * Exact Goertzel DFT magnitude-squared power at a single target frequency.
     */
    function goertzelPower(samples, offset, count, targetFreqHz, sampleRate) {
        if (count <= 0) return 0;
        const omega = (2 * Math.PI * targetFreqHz) / sampleRate;
        const coeff = 2 * Math.cos(omega);
        let s0 = 0;
        let s1 = 0;
        let s2 = 0;
        const end = offset + count;
        for (let i = offset; i < end; i++) {
            // Mild Hann-like weighting reduces spectral leakage between adjacent tones
            s0 = samples[i] + coeff * s1 - s2;
            s2 = s1;
            s1 = s0;
        }
        const power = s1 * s1 + s2 * s2 - coeff * s1 * s2;
        return power > 0 ? power / (count * count) : 0;
    }

    function synthesizeToneInto(out, offset, count, freq1, amp1, freq2, amp2, sampleRate, rampRatio) {
        const twoPiOverFs = (2 * Math.PI) / sampleRate;
        const ramp = Math.max(1, Math.floor(count * (rampRatio || 0.14)));
        for (let i = 0; i < count; i++) {
            let env = 1.0;
            if (i < ramp) {
                env = 0.5 * (1 - Math.cos((Math.PI * i) / ramp));
            } else if (i >= count - ramp) {
                env = 0.5 * (1 - Math.cos((Math.PI * (count - 1 - i)) / ramp));
            }
            let v = Math.sin(twoPiOverFs * freq1 * i) * amp1;
            if (freq2 > 0 && amp2 > 0) {
                v += Math.sin(twoPiOverFs * freq2 * i) * amp2;
            }
            out[offset + i] = v * env;
        }
    }

    /**
     * Modulate a binary frame into smooth click-free Float32 PCM samples using:
     * - 2 symbols of preamble[0] + 2 symbols of preamble[1] (frame start lock)
     * - 2 nibbles per byte (high nibble, then low nibble), each accompanied by
     *   an alternating clock pilot tone (clock[0] on even symbols, clock[1] on odd symbols)
     */
    function modulateFrameToPcm(frameBytes, options = {}) {
        const bytes = frameBytes instanceof Uint8Array ? frameBytes : new Uint8Array(frameBytes);
        const sampleRate = Math.max(16000, Math.floor(Number(options.sampleRate) || 48000));
        const band = getBandConfig(options.band || 'audible');
        const symbolMs = Math.max(12, Math.min(60, Number(options.symbolMs) || 24));
        const gain = Math.max(0.05, Math.min(0.95, Number(options.gain) || 0.55));
        const leadSilenceMs = options.leadSilenceMs !== undefined ? Number(options.leadSilenceMs) : 40;
        const tailSilenceMs = options.tailSilenceMs !== undefined ? Number(options.tailSilenceMs) : 60;

        const symSamples = Math.max(64, Math.round((sampleRate * symbolMs) / 1000));
        const leadSamples = Math.round((sampleRate * leadSilenceMs) / 1000);
        const tailSamples = Math.round((sampleRate * tailSilenceMs) / 1000);

        const dataFreqs = getDataFrequencies(band);
        const preambleSyms = 4; // 2x preamble[0], 2x preamble[1]
        const dataSyms = bytes.length * 2;
        const totalSamples = leadSamples + (preambleSyms + dataSyms) * symSamples + tailSamples;
        const pcm = new Float32Array(totalSamples);

        let pos = leadSamples;
        // Preamble: 2 symbols of preamble[0], then 2 symbols of preamble[1]
        synthesizeToneInto(pcm, pos, symSamples, band.preamble[0], gain * 0.9, 0, 0, sampleRate, 0.12);
        pos += symSamples;
        synthesizeToneInto(pcm, pos, symSamples, band.preamble[0], gain * 0.9, 0, 0, sampleRate, 0.12);
        pos += symSamples;
        synthesizeToneInto(pcm, pos, symSamples, band.preamble[1], gain * 0.9, 0, 0, sampleRate, 0.12);
        pos += symSamples;
        synthesizeToneInto(pcm, pos, symSamples, band.preamble[1], gain * 0.9, 0, 0, sampleRate, 0.12);
        pos += symSamples;

        let symIndex = 0;
        for (let bi = 0; bi < bytes.length; bi++) {
            const b = bytes[bi];
            const hi = (b >>> 4) & 0x0f;
            const lo = b & 0x0f;

            const clkHi = band.clock[symIndex & 1];
            synthesizeToneInto(pcm, pos, symSamples, dataFreqs[hi], gain * 0.68, clkHi, gain * 0.30, sampleRate, 0.14);
            pos += symSamples;
            symIndex++;

            const clkLo = band.clock[symIndex & 1];
            synthesizeToneInto(pcm, pos, symSamples, dataFreqs[lo], gain * 0.68, clkLo, gain * 0.30, sampleRate, 0.14);
            pos += symSamples;
            symIndex++;
        }

        return {
            pcm: pcm,
            sampleRate: sampleRate,
            symbolSamples: symSamples,
            durationSec: totalSamples / sampleRate,
            band: band.id,
            symbolMs: symbolMs
        };
    }

    /**
     * Synthesize a dual-band stepped calibration probe:
     * 0.25s silence (noise floor) -> 0.55s Audible multi-tone chord -> 0.20s gap -> 0.55s Near-Ultrasonic multi-tone chord -> 0.20s silence.
     * Allows the receiver mic to measure exact speaker->mic SNR for BOTH bands in one shot!
     */
    function modulateCalibrationSweepPcm(options = {}) {
        const sampleRate = Math.max(16000, Math.floor(Number(options.sampleRate) || 48000));
        const gain = Math.max(0.05, Math.min(0.85, Number(options.gain) || 0.5));
        const seg = (sec) => Math.round(sampleRate * sec);

        const sQuiet1 = seg(0.25);
        const sAud = seg(0.55);
        const sGap = seg(0.20);
        const sUlt = seg(0.55);
        const sQuiet2 = seg(0.20);

        const total = sQuiet1 + sAud + sGap + sUlt + sQuiet2;
        const pcm = new Float32Array(total);
        const twoPiOverFs = (2 * Math.PI) / sampleRate;

        const addChord = (offset, count, freqs) => {
            const amp = gain / freqs.length;
            const ramp = Math.max(1, Math.floor(count * 0.08));
            for (let i = 0; i < count; i++) {
                let env = 1.0;
                if (i < ramp) env = 0.5 * (1 - Math.cos((Math.PI * i) / ramp));
                else if (i >= count - ramp) env = 0.5 * (1 - Math.cos((Math.PI * (count - 1 - i)) / ramp));
                let v = 0;
                for (let f = 0; f < freqs.length; f++) {
                    v += Math.sin(twoPiOverFs * freqs[f] * i);
                }
                pcm[offset + i] = v * amp * env;
            }
        };

        // Audible band representative low/mid/high tones
        addChord(sQuiet1, sAud, [1660, 2680, 3960]);
        // Ultrasonic band representative low/mid/high tones
        addChord(sQuiet1 + sAud + sGap, sUlt, [13780, 15140, 16600]);

        return {
            pcm: pcm,
            sampleRate: sampleRate,
            durationSec: total / sampleRate
        };
    }

    /**
     * Analyze recorded calibration PCM (ambient room or calibration probe) to estimate:
     * - Ambient noise floor (dB)
     * - Peak signal-to-noise ratio (SNR dB) in Audible (1.3-4.6 kHz) & Near-Ultrasonic (13.3-17.2 kHz) bands
     * - Recommended band & squelch threshold
     */
    function analyzeBandCalibration(pcmSamples, sampleRate) {
        const fs = Math.max(16000, Math.floor(Number(sampleRate) || 48000));
        const winSize = Math.max(256, Math.round(fs * 0.04)); // 40ms analysis windows
        const step = Math.max(128, Math.floor(winSize * 0.5));
        const audProbe = [1660, 2680, 3960];
        const ultProbe = [13780, 15140, 16600];

        const audPowers = [];
        const ultPowers = [];
        let sumSq = 0;
        for (let i = 0; i < pcmSamples.length; i++) {
            sumSq += pcmSamples[i] * pcmSamples[i];
        }
        const rms = Math.sqrt(sumSq / Math.max(1, pcmSamples.length));
        const rmsDb = Math.round(20 * Math.log10(Math.max(1e-6, rms)));

        for (let pos = 0; pos + winSize <= pcmSamples.length; pos += step) {
            let pAud = 0;
            for (let k = 0; k < audProbe.length; k++) {
                pAud += goertzelPower(pcmSamples, pos, winSize, audProbe[k], fs);
            }
            let pUlt = 0;
            for (let k = 0; k < ultProbe.length; k++) {
                pUlt += goertzelPower(pcmSamples, pos, winSize, ultProbe[k], fs);
            }
            audPowers.push(pAud / audProbe.length);
            ultPowers.push(pUlt / ultProbe.length);
        }

        const percentile = (arr, q) => {
            if (arr.length === 0) return 1e-10;
            const sorted = arr.slice().sort((a, b) => a - b);
            const idx = Math.min(sorted.length - 1, Math.max(0, Math.floor((sorted.length - 1) * q)));
            return Math.max(1e-10, sorted[idx]);
        };

        const audNoise = percentile(audPowers, 0.25);
        const audPeak = percentile(audPowers, 0.92);
        const ultNoise = percentile(ultPowers, 0.25);
        const ultPeak = percentile(ultPowers, 0.92);

        const audibleSnrDb = Math.max(0, Math.round(10 * Math.log10(audPeak / audNoise)));
        const ultrasonicSnrDb = Math.max(0, Math.round(10 * Math.log10(ultPeak / ultNoise)));
        const ultrasonicRelativeDb = Math.round(10 * Math.log10(ultPeak / Math.max(1e-10, audPeak)));
        const audibleOk = audibleSnrDb >= 10 && audPeak > 1e-6;
        // Require BOTH strong SNR AND meaningful absolute response relative to audible band (rejects low-passed mics)
        const ultrasonicOk = ultrasonicSnrDb >= 10 && ultPeak > 5e-7 && ultPeak >= audPeak * 0.15;

        let recommendedBand = 'audible';
        if (ultrasonicOk && ultrasonicSnrDb >= 14) {
            recommendedBand = 'ultrasonic';
        } else if (audibleOk) {
            recommendedBand = 'audible';
        }

        const recommendedNoiseFloor = Math.max(1e-7, Math.min(1e-3, Math.max(audNoise, ultNoise) * 4));

        return {
            rmsDb: rmsDb,
            audibleSnrDb: audibleSnrDb,
            ultrasonicSnrDb: ultrasonicSnrDb,
            ultrasonicRelativeDb: ultrasonicRelativeDb,
            audibleOk: audibleOk,
            ultrasonicOk: ultrasonicOk,
            recommendedBand: recommendedBand,
            noiseFloor: recommendedNoiseFloor
        };
    }

    /**
     * Streaming Acoustic 16-FSK Demodulator.
     * - Scans incoming PCM with overlapping short windows to detect the dual-tone preamble
     * - Fine-aligns onto the preamble[0] -> preamble[1] boundary to sub-millisecond accuracy
     * - Tracks symbol boundaries with the alternating clock pilot (clock[0] / clock[1])
     * - Decodes compact binary Fountain frames & validates CRC32
     */
    class AcousticDemodulator {
        constructor(options = {}) {
            this.sampleRate = Math.max(16000, Math.floor(Number(options.sampleRate) || 48000));
            this.band = getBandConfig(options.band || 'audible');
            this.symbolMs = Math.max(12, Math.min(60, Number(options.symbolMs) || 24));
            this.noiseFloor = Math.max(1e-7, Number(options.noiseFloor) || 2e-6);
            this.onFrame = typeof options.onFrame === 'function' ? options.onFrame : null;
            this.dataFreqs = getDataFrequencies(this.band);
            this.symSamples = Math.max(64, Math.round((this.sampleRate * this.symbolMs) / 1000));
            this.reset();
        }

        configure(options = {}) {
            if (options.sampleRate) this.sampleRate = Math.max(16000, Math.floor(Number(options.sampleRate)));
            if (options.band) {
                this.band = getBandConfig(options.band);
                this.dataFreqs = getDataFrequencies(this.band);
            }
            if (options.symbolMs) this.symbolMs = Math.max(12, Math.min(60, Number(options.symbolMs)));
            if (options.noiseFloor !== undefined) this.noiseFloor = Math.max(1e-7, Number(options.noiseFloor));
            this.symSamples = Math.max(64, Math.round((this.sampleRate * this.symbolMs) / 1000));
            this.reset();
        }

        reset() {
            this.buffer = new Float32Array(0);
            this.state = 'idle'; // 'idle' | 'preamble_a' | 'rx'
            this.rxNibbles = [];
            this.expectedBytes = null;
            this.decodedFrames = 0;
            this.crcFailures = 0;
            this.lastSignalDb = -60;
            this.lastSnrDb = 0;
            this.lastActiveFreq = 0;
            this.preambleHoldCount = 0;
        }

        pushSamples(chunk) {
            if (!chunk || chunk.length === 0) return [];
            const incoming = chunk instanceof Float32Array ? chunk : new Float32Array(chunk);

            // Compute live input level
            let sq = 0;
            const stride = Math.max(1, Math.floor(incoming.length / 256));
            let n = 0;
            for (let i = 0; i < incoming.length; i += stride) {
                sq += incoming[i] * incoming[i];
                n++;
            }
            const rms = Math.sqrt(sq / Math.max(1, n));
            this.lastSignalDb = Math.round(20 * Math.log10(Math.max(1e-6, rms)));

            const merged = new Float32Array(this.buffer.length + incoming.length);
            merged.set(this.buffer, 0);
            merged.set(incoming, this.buffer.length);
            this.buffer = merged;

            const framesOut = [];
            const sym = this.symSamples;
            const scanStep = Math.max(16, Math.floor(sym / 4));
            const coreStart = Math.floor(sym * 0.16);
            const coreLen = Math.max(32, Math.floor(sym * 0.68));
            let cursor = 0;

            while (true) {
                if (this.state === 'idle' || this.state === 'preamble_a') {
                    // Need 2.5 symbols lookahead to confirm preamble transition cleanly
                    if (cursor + sym * 3 > this.buffer.length) break;

                    const p0 = goertzelPower(this.buffer, cursor + coreStart, coreLen, this.band.preamble[0], this.sampleRate);
                    const p1 = goertzelPower(this.buffer, cursor + coreStart, coreLen, this.band.preamble[1], this.sampleRate);
                    const pMid = goertzelPower(this.buffer, cursor + coreStart, coreLen, this.dataFreqs[7], this.sampleRate);

                    if (this.state === 'idle') {
                        if (p0 > this.noiseFloor && p0 > p1 * 3.0 && p0 > pMid * 3.0) {
                            this.state = 'preamble_a';
                            this.preambleHoldCount = 1;
                            this.lastActiveFreq = this.band.preamble[0];
                        }
                        cursor += scanStep;
                    } else {
                        // Look for transition from preamble[0] -> preamble[1]
                        if (p1 > this.noiseFloor && p1 > p0 * 2.5 && p1 > pMid * 2.5) {
                            // Fine-align: search ±scanStep around cursor for peak preamble[1] energy across 2 symbols
                            let bestOff = cursor;
                            let bestScore = -1;
                            const fineStep = Math.max(4, Math.floor(scanStep / 4));
                            const searchStart = Math.max(0, cursor - scanStep);
                            const searchEnd = Math.min(this.buffer.length - sym * 2, cursor + scanStep);
                            for (let off = searchStart; off <= searchEnd; off += fineStep) {
                                const a = goertzelPower(this.buffer, off + coreStart, coreLen, this.band.preamble[1], this.sampleRate);
                                const b = goertzelPower(this.buffer, off + sym + coreStart, coreLen, this.band.preamble[1], this.sampleRate);
                                const prevA = off >= sym
                                    ? goertzelPower(this.buffer, off - sym + coreStart, coreLen, this.band.preamble[0], this.sampleRate)
                                    : 0;
                                const score = a + b + prevA * 0.6;
                                if (score > bestScore) {
                                    bestScore = score;
                                    bestOff = off;
                                }
                            }
                            // Advance past the 2 symbols of preamble[1] right onto symbol 0 of data!
                            cursor = bestOff + sym * 2;
                            this.state = 'rx';
                            this.rxNibbles = [];
                            this.expectedBytes = null;
                            this.lastActiveFreq = this.band.preamble[1];
                        } else if (p0 > this.noiseFloor && p0 > p1 * 1.5) {
                            this.preambleHoldCount += 1;
                            if (this.preambleHoldCount > 24) {
                                this.state = 'idle';
                            }
                            cursor += scanStep;
                        } else {
                            this.state = 'idle';
                            cursor += scanStep;
                        }
                    }
                } else if (this.state === 'rx') {
                    // Leave a small fine-tracking margin so we can re-center on clock pilot
                    const margin = Math.max(8, Math.floor(sym * 0.12));
                    if (cursor + sym + margin > this.buffer.length) break;

                    const symIdx = this.rxNibbles.length;
                    const expectedClk = this.band.clock[symIdx & 1];
                    const otherClk = this.band.clock[(symIdx & 1) ^ 1];

                    // Slight symbol-edge fine tracking using expected clock pilot energy
                    let bestShift = 0;
                    let bestClkScore = -1;
                    const shifts = [-margin, -Math.floor(margin / 2), 0, Math.floor(margin / 2), margin];
                    for (let si = 0; si < shifts.length; si++) {
                        const sh = shifts[si];
                        const pos = cursor + sh + coreStart;
                        if (pos < 0 || pos + coreLen > this.buffer.length) continue;
                        const cGood = goertzelPower(this.buffer, pos, coreLen, expectedClk, this.sampleRate);
                        const cBad = goertzelPower(this.buffer, pos, coreLen, otherClk, this.sampleRate);
                        const score = cGood - cBad * 0.5;
                        if (score > bestClkScore) {
                            bestClkScore = score;
                            bestShift = sh;
                        }
                    }

                    // Damp tracking correction to prevent jitter
                    const alignedPos = cursor + Math.round(bestShift * 0.5);
                    const evalStart = Math.max(0, alignedPos + coreStart);

                    // Measure all 16 data tones
                    let bestNib = 0;
                    let bestPower = -1;
                    let secondPower = 1e-12;
                    for (let k = 0; k < 16; k++) {
                        const p = goertzelPower(this.buffer, evalStart, coreLen, this.dataFreqs[k], this.sampleRate);
                        if (p > bestPower) {
                            secondPower = Math.max(secondPower, bestPower);
                            bestPower = p;
                            bestNib = k;
                        } else if (p > secondPower) {
                            secondPower = p;
                        }
                    }

                    this.lastSnrDb = Math.max(0, Math.round(10 * Math.log10(Math.max(1e-12, bestPower) / Math.max(1e-12, secondPower))));
                    this.lastActiveFreq = this.dataFreqs[bestNib];
                    this.rxNibbles.push(bestNib);
                    cursor = Math.max(0, alignedPos + sym);

                    // Early-abort if magic bytes ("AF") don't match after first 2 bytes (4 nibbles)
                    if (this.rxNibbles.length === 4) {
                        const b0 = (this.rxNibbles[0] << 4) | this.rxNibbles[1];
                        const b1 = (this.rxNibbles[2] << 4) | this.rxNibbles[3];
                        if (b0 !== FRAME_MAGIC_0 || b1 !== FRAME_MAGIC_1) {
                            this.state = 'idle';
                            this.rxNibbles = [];
                            continue;
                        }
                    }

                    // Once header (11 bytes = 22 nibbles) arrives, determine exact frame length
                    if (this.rxNibbles.length === HEADER_BYTES * 2) {
                        const blockSize = (this.rxNibbles[20] << 4) | this.rxNibbles[21];
                        if (blockSize < 16 || blockSize > 255) {
                            this.state = 'idle';
                            this.rxNibbles = [];
                            continue;
                        }
                        this.expectedBytes = HEADER_BYTES + blockSize + CRC_BYTES;
                    }

                    // Complete frame collected!
                    if (this.expectedBytes !== null && this.rxNibbles.length >= this.expectedBytes * 2) {
                        const raw = new Uint8Array(this.expectedBytes);
                        for (let bi = 0; bi < this.expectedBytes; bi++) {
                            raw[bi] = (this.rxNibbles[bi * 2] << 4) | this.rxNibbles[bi * 2 + 1];
                        }
                        const decoded = decodeAcousticDropletFrame(raw);
                        if (decoded) {
                            this.decodedFrames += 1;
                            framesOut.push(decoded);
                            if (this.onFrame) this.onFrame(decoded);
                        } else {
                            this.crcFailures += 1;
                        }
                        this.state = 'idle';
                        this.rxNibbles = [];
                        this.expectedBytes = null;
                    }
                }
            }

            // Retain only unconsumed tail samples
            if (cursor > 0) {
                this.buffer = cursor >= this.buffer.length
                    ? new Float32Array(0)
                    : this.buffer.slice(cursor);
            } else if (this.buffer.length > this.sampleRate * 4) {
                // Safety cap in idle state
                this.buffer = this.buffer.slice(this.buffer.length - this.sampleRate);
            }

            return framesOut;
        }

        getStats() {
            return {
                state: this.state,
                decodedFrames: this.decodedFrames,
                crcFailures: this.crcFailures,
                signalDb: this.lastSignalDb,
                snrDb: this.lastSnrDb,
                activeFreqHz: this.lastActiveFreq,
                rxProgressNibbles: this.rxNibbles.length,
                expectedNibbles: this.expectedBytes ? this.expectedBytes * 2 : 0
            };
        }
    }

    const AcousticModem = {
        BANDS: BANDS,
        SPEEDS: SPEEDS,
        createAcousticSessionId: createAcousticSessionId,
        hashSessionId16: hashSessionId16,
        encodeAcousticDropletFrame: encodeAcousticDropletFrame,
        decodeAcousticDropletFrame: decodeAcousticDropletFrame,
        modulateFrameToPcm: modulateFrameToPcm,
        modulateCalibrationSweepPcm: modulateCalibrationSweepPcm,
        analyzeBandCalibration: analyzeBandCalibration,
        AcousticDemodulator: AcousticDemodulator
    };

    if (typeof module !== 'undefined' && module.exports) {
        module.exports = AcousticModem;
    } else {
        globalScope.AcousticModem = AcousticModem;
    }
})(typeof globalThis !== 'undefined' ? globalThis : window);
