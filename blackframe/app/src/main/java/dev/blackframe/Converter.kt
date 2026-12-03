package dev.blackframe

import android.content.Context
import android.media.MediaCodec
import android.media.MediaCodecInfo
import android.media.MediaExtractor
import android.media.MediaFormat
import android.media.MediaMuxer
import android.net.Uri
import android.view.Surface
import android.graphics.Color
import java.io.File
import java.nio.ByteBuffer

/** Audio file -> MP4 (AAC + black H.264). Blocking; run off the main thread. */
class Converter(
    private val context: Context,
    private val input: Uri,
    private val output: File,
    private val onProgress: (Float) -> Unit
) {
    private class Sample(val track: Int, val data: ByteArray, val pts: Long, val flags: Int)

    private val W = 320
    private val H = 240
    private val FPS = 2
    private val frameUs = 1_000_000L / FPS

    private var extractor: MediaExtractor? = null
    private var decoder: MediaCodec? = null
    private var aEnc: MediaCodec? = null
    private var vEnc: MediaCodec? = null
    private var surface: Surface? = null
    private var muxer: MediaMuxer? = null
    private var muxerStarted = false
    private var aTrack = -1
    private var vTrack = -1
    private val pending = ArrayList<Sample>()

    private var drawn = 0L
    private var emitted = 0L
    private var vDone = false
    private var aDone = false

    fun run() {
        try {
            doRun()
        } catch (t: Throwable) {
            output.delete()
            throw t
        } finally {
            try { decoder?.stop() } catch (_: Throwable) {}
            try { decoder?.release() } catch (_: Throwable) {}
            try { aEnc?.stop() } catch (_: Throwable) {}
            try { aEnc?.release() } catch (_: Throwable) {}
            try { vEnc?.stop() } catch (_: Throwable) {}
            try { vEnc?.release() } catch (_: Throwable) {}
            try { surface?.release() } catch (_: Throwable) {}
            try { extractor?.release() } catch (_: Throwable) {}
            try { if (muxerStarted) muxer?.stop() } catch (_: Throwable) {}
            try { muxer?.release() } catch (_: Throwable) {}
        }
    }

    private fun doRun() {
        val ex = MediaExtractor()
        extractor = ex
        ex.setDataSource(context, input, null)
        var trackIdx = -1
        var inFmt: MediaFormat? = null
        for (i in 0 until ex.trackCount) {
            val f = ex.getTrackFormat(i)
            if ((f.getString(MediaFormat.KEY_MIME) ?: "").startsWith("audio/")) {
                trackIdx = i; inFmt = f; break
            }
        }
        if (trackIdx < 0 || inFmt == null) throw IllegalStateException("В файле нет аудиодорожки")
        ex.selectTrack(trackIdx)
        val durationUs = if (inFmt.containsKey(MediaFormat.KEY_DURATION)) inFmt.getLong(MediaFormat.KEY_DURATION) else 0L

        val dec = MediaCodec.createDecoderByType(inFmt.getString(MediaFormat.KEY_MIME)!!)
        decoder = dec
        dec.configure(inFmt, null, null, 0)
        dec.start()

        output.parentFile?.mkdirs()
        if (output.exists()) output.delete()
        muxer = MediaMuxer(output.absolutePath, MediaMuxer.OutputFormat.MUXER_OUTPUT_MPEG_4)

        // Video encoder
        val vf = MediaFormat.createVideoFormat(MediaFormat.MIMETYPE_VIDEO_AVC, W, H)
        vf.setInteger(MediaFormat.KEY_COLOR_FORMAT, MediaCodecInfo.CodecCapabilities.COLOR_FormatSurface)
        vf.setInteger(MediaFormat.KEY_BIT_RATE, 100_000)
        vf.setInteger(MediaFormat.KEY_FRAME_RATE, FPS)
        vf.setInteger(MediaFormat.KEY_I_FRAME_INTERVAL, 1)
        val ve = MediaCodec.createEncoderByType(MediaFormat.MIMETYPE_VIDEO_AVC)
        vEnc = ve
        ve.configure(vf, null, null, MediaCodec.CONFIGURE_FLAG_ENCODE)
        surface = ve.createInputSurface()
        ve.start()

        val estFrames = if (durationUs > 0) durationUs / frameUs + 1 else 1L
        val preDraw = minOf(5L, maxOf(1L, estFrames))
        while (drawn < preDraw) drawFrame()
        drainVideo(0)

        val info = MediaCodec.BufferInfo()
        val encInfo = MediaCodec.BufferInfo()
        var extractorDone = false
        var decEos = false
        var encEosSent = false
        var sampleRate = 0
        var channels = 0
        var pcmIdx = -1
        var pcmOff = 0
        var pcmLeft = 0
        var totalBytes = 0L
        var lastProgress = -1f

        fun audioPts(): Long =
            if (sampleRate > 0 && channels > 0) totalBytes / (2L * channels) * 1_000_000L / sampleRate else 0L

        while (!aDone) {
            // 1. feed decoder
            if (!extractorDone) {
                val i = dec.dequeueInputBuffer(0)
                if (i >= 0) {
                    val buf = dec.getInputBuffer(i)!!
                    val n = ex.readSampleData(buf, 0)
                    if (n < 0) {
                        dec.queueInputBuffer(i, 0, 0, 0, MediaCodec.BUFFER_FLAG_END_OF_STREAM)
                        extractorDone = true
                    } else {
                        dec.queueInputBuffer(i, 0, n, ex.sampleTime, 0)
                        ex.advance()
                    }
                }
            }
            // 2. pull decoder output
            if (pcmIdx < 0 && !decEos) {
                val o = dec.dequeueOutputBuffer(info, 0)
                if (o == MediaCodec.INFO_OUTPUT_FORMAT_CHANGED) {
                    val of = dec.outputFormat
                    sampleRate = of.getInteger(MediaFormat.KEY_SAMPLE_RATE)
                    channels = of.getInteger(MediaFormat.KEY_CHANNEL_COUNT)
                    if (aEnc == null) startAudioEncoder(sampleRate, channels)
                } else if (o >= 0) {
                    if (info.flags and MediaCodec.BUFFER_FLAG_END_OF_STREAM != 0) decEos = true
                    if (info.size > 0 && aEnc != null) {
                        pcmIdx = o; pcmOff = info.offset; pcmLeft = info.size
                    } else {
                        dec.releaseOutputBuffer(o, false)
                    }
                }
            }
            val enc = aEnc
            // 3. feed encoder
            if (enc != null) {
                if (pcmIdx >= 0) {
                    val i = enc.dequeueInputBuffer(0)
                    if (i >= 0) {
                        val ib = enc.getInputBuffer(i)!!
                        ib.clear()
                        val n = minOf(ib.remaining(), pcmLeft)
                        val src = dec.getOutputBuffer(pcmIdx)!!
                        src.limit(pcmOff + n).position(pcmOff)
                        ib.put(src)
                        enc.queueInputBuffer(i, 0, n, audioPts(), 0)
                        totalBytes += n
                        pcmOff += n
                        pcmLeft -= n
                        if (pcmLeft <= 0) {
                            dec.releaseOutputBuffer(pcmIdx, false)
                            pcmIdx = -1
                        }
                    }
                } else if (decEos && !encEosSent) {
                    val i = enc.dequeueInputBuffer(0)
                    if (i >= 0) {
                        enc.queueInputBuffer(i, 0, 0, audioPts(), MediaCodec.BUFFER_FLAG_END_OF_STREAM)
                        encEosSent = true
                    }
                }
                // 4. drain encoder
                while (true) {
                    val o = enc.dequeueOutputBuffer(encInfo, if (encEosSent) 10_000 else 0)
                    if (o == MediaCodec.INFO_OUTPUT_FORMAT_CHANGED) {
                        aTrack = muxer!!.addTrack(enc.outputFormat)
                        tryStart()
                    } else if (o >= 0) {
                        val ob = enc.getOutputBuffer(o)!!
                        if (encInfo.size > 0 && encInfo.flags and MediaCodec.BUFFER_FLAG_CODEC_CONFIG == 0) {
                            ob.position(encInfo.offset).limit(encInfo.offset + encInfo.size)
                            write(aTrack, ob, encInfo.presentationTimeUs, encInfo.flags)
                        }
                        enc.releaseOutputBuffer(o, false)
                        if (encInfo.flags and MediaCodec.BUFFER_FLAG_END_OF_STREAM != 0) { aDone = true; break }
                    } else break
                }
            }
            // 5. video, interleaved by audio time
            val now = audioPts()
            if (!muxerStarted && vTrack < 0) {
                if (drawn < minOf(30L, estFrames)) drawFrame()
            } else {
                while (drawn * frameUs <= now && drawn < estFrames + 2) drawFrame()
            }
            drainVideo(0)

            if (durationUs > 0) {
                val p = (now.toFloat() / durationUs).coerceIn(0f, 1f)
                if (p - lastProgress >= 0.01f) { lastProgress = p; onProgress(p) }
            }
        }

        // finish video: last frame at or after the end of audio
        val total = audioPts()
        val need = (total + frameUs - 1) / frameUs + 1
        while (drawn < need) drawFrame()
        ve.signalEndOfInputStream()
        var guard = 0
        while (!vDone) {
            drainVideo(20_000)
            if (++guard > 3000) throw IllegalStateException("Таймаут видеокодера")
        }
        if (!muxerStarted) throw IllegalStateException("Не удалось создать файл")
        onProgress(1f)
    }

    private fun startAudioEncoder(rate: Int, ch: Int) {
        val f = MediaFormat.createAudioFormat(MediaFormat.MIMETYPE_AUDIO_AAC, rate, ch)
        f.setInteger(MediaFormat.KEY_AAC_PROFILE, MediaCodecInfo.CodecProfileLevel.AACObjectLC)
        f.setInteger(MediaFormat.KEY_BIT_RATE, 128_000)
        f.setInteger(MediaFormat.KEY_MAX_INPUT_SIZE, 16384)
        val e = MediaCodec.createEncoderByType(MediaFormat.MIMETYPE_AUDIO_AAC)
        aEnc = e
        e.configure(f, null, null, MediaCodec.CONFIGURE_FLAG_ENCODE)
        e.start()
    }

    private fun drawFrame() {
        val s = surface!!
        val c = try { s.lockCanvas(null) } catch (_: Throwable) { s.lockHardwareCanvas() }
        try {
            c.drawColor(Color.BLACK)
        } finally {
            s.unlockCanvasAndPost(c)
        }
        drawn++
    }

    private fun drainVideo(timeoutUs: Long) {
        val ve = vEnc ?: return
        val bi = MediaCodec.BufferInfo()
        while (!vDone) {
            val o = ve.dequeueOutputBuffer(bi, timeoutUs)
            if (o == MediaCodec.INFO_OUTPUT_FORMAT_CHANGED) {
                vTrack = muxer!!.addTrack(ve.outputFormat)
                tryStart()
            } else if (o >= 0) {
                val ob = ve.getOutputBuffer(o)!!
                if (bi.size > 0 && bi.flags and MediaCodec.BUFFER_FLAG_CODEC_CONFIG == 0) {
                    ob.position(bi.offset).limit(bi.offset + bi.size)
                    // Surface frames carry wall-clock stamps; replace with exact 1/FPS grid.
                    write(vTrack, ob, emitted * frameUs, bi.flags)
                    emitted++
                }
                ve.releaseOutputBuffer(o, false)
                if (bi.flags and MediaCodec.BUFFER_FLAG_END_OF_STREAM != 0) vDone = true
            } else break
        }
    }

    private fun tryStart() {
        if (!muxerStarted && aTrack >= 0 && vTrack >= 0) {
            muxer!!.start()
            muxerStarted = true
            for (s in pending) writeNow(s)
            pending.clear()
        }
    }

    private fun write(track: Int, buf: ByteBuffer, pts: Long, flags: Int) {
        val bytes = ByteArray(buf.remaining())
        buf.get(bytes)
        val s = Sample(track, bytes, pts, flags and MediaCodec.BUFFER_FLAG_KEY_FRAME)
        if (muxerStarted) writeNow(s) else pending.add(s)
    }

    private fun writeNow(s: Sample) {
        val bi = MediaCodec.BufferInfo()
        bi.set(0, s.data.size, s.pts, s.flags)
        muxer!!.writeSampleData(s.track, ByteBuffer.wrap(s.data), bi)
    }
}
