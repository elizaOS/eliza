// spec/os/voice/liveCapture.md, "An availability probe keeps at most one idle detector, which the next capture takes"
package ai.eliza.voice;

import java.io.File;
import java.io.IOException;
import java.nio.charset.StandardCharsets;
import java.util.concurrent.CancellationException;
import java.util.concurrent.atomic.AtomicLong;
import java.util.ArrayList;
import java.util.List;

/**
 * One owner for a consumer's fused text, embedding, speech and ASR context.
 * Calls run on the consumer's worker. Trim releases all native model memory;
 * the next call loads it again. Close is terminal. No model is loaded by the
 * constructor. A voice bundle can serve speech without a text model.
 *
 * <p>Independent consumers that share one session (the process-wide
 * {@link VoiceAssets#sharedInference}) each use their own {@link #client}. Their
 * calls still serialize on the session, but a client's {@link Client#cancel}
 * fences only that client's calls, and its {@link Client#release} frees the
 * models only once no other client holds them. The session's own
 * {@link #cancel}, {@link #trimMemory} and {@link #close} act on every caller.
 *
 * <p>Voice activity detection ({@link #openVad}) has its own small native
 * context and lock under the same owner: microphone capture keeps running while
 * a synthesis stream holds the speech lock (full duplex), and output
 * cancellation never fences input.
 *
 * <p>Speech output speaks English by default. A bundle with more speech
 * languages ({@link VoiceBundleAssets.Installation#voices}, for example
 * Castilian Spanish) loads each one on first use into its own voice slot of the
 * same context; the language overloads of {@link #synthesize} and
 * {@link #synthesizeStream} pick it, and {@link #speechLanguages} lists them.
 */
public final class InferenceSession implements AutoCloseable {
    private final File bundleDir;
    private final File voiceModel;
    private final File lexicon;
    private final File espeakDir;
    private final java.util.Map<String, File> otherVoices;
    private final java.util.Map<String, ParadeeVoice> loadedOther = new java.util.concurrent.ConcurrentHashMap<>();
    /** Caller-set speed ranges by language ({min, max}); applied at each load. Guarded by this. */
    private final java.util.Map<String, float[]> speedRanges = new java.util.HashMap<>();
    private final AtomicLong generation = new AtomicLong();
    private volatile ParadeeVoice voice;
    private volatile NativeAsr asr;
    private volatile boolean closed;
    private volatile Thread streamingThread;
    private long context;
    private final List<TextStream> textStreams = new ArrayList<>();
    private final Object vadLock = new Object();
    private final VadOps vadOps;
    private long vadContext; // Guarded by vadLock.
    private long standbyVad; // Guarded by vadLock: the probed VAD handle the next openVad takes.
    private boolean vadVerified; // Guarded by vadLock: cached VAD availability for this session.
    private final List<Vad> vads = new ArrayList<>(); // Guarded by vadLock.

    interface VadOps {
        boolean supported();
        long createContext(String bundlePath);
        void destroyContext(long context);
        long open(long context);
        float[] processBatch(long handle, float[] pcm16kMono);
        void reset(long handle);
        void close(long handle);
    }

    private static final VadOps NATIVE_VAD_OPS = new VadOps() {
        @Override public boolean supported() { return VoiceNative.nativeVadSupported() == 1; }
        @Override public long createContext(String bundlePath) { return VoiceNative.nativeContextCreate(bundlePath); }
        @Override public void destroyContext(long context) { VoiceNative.nativeContextDestroy(context); }
        @Override public long open(long context) { return VoiceNative.nativeVadOpen(context); }
        @Override public float[] processBatch(long handle, float[] pcm16kMono) { return VoiceNative.nativeVadProcessBatch(handle, pcm16kMono); }
        @Override public void reset(long handle) { VoiceNative.nativeVadReset(handle); }
        @Override public void close(long handle) { VoiceNative.nativeVadClose(handle); }
    };
    private final Object runningLock = new Object();
    private Client running; // Guarded by runningLock: the client whose call holds this session.
    private final Object clientsLock = new Object();
    private int holders; // Guarded by clientsLock: clients holding the models since their last release.

    /** The default bundle layout: English Paradee-8M v1.2 and, when present, Spanish Delibes-8M-esES. */
    public static final String DEFAULT_MODEL = "tts/paradee/paradee-8m-v1_2.gguf";
    public static final String DEFAULT_SPANISH_MODEL = "tts/paradee/delibes-8m-eses.gguf";

    public InferenceSession(File bundleDir) throws IOException {
        this(bundleDir, new File(bundleDir, DEFAULT_MODEL),
                new File(bundleDir, "tts/paradee/misaki-en-us.lex"),
                new File(bundleDir, "tts/paradee/espeak-ng-data").isDirectory()
                        ? new File(bundleDir, "tts/paradee") : null,
                new File(bundleDir, DEFAULT_SPANISH_MODEL).isFile()
                        && new File(bundleDir, "tts/paradee/espeak-ng-data/es_dict").isFile()
                        ? java.util.Collections.singletonMap("es", new File(bundleDir, DEFAULT_SPANISH_MODEL))
                        : java.util.Collections.emptyMap());
    }

    InferenceSession(File bundleDir, File voiceModel, File lexicon, File espeakDir) throws IOException {
        this(bundleDir, voiceModel, lexicon, espeakDir, java.util.Collections.emptyMap());
    }

    InferenceSession(File bundleDir, File voiceModel, File lexicon, File espeakDir,
            java.util.Map<String, File> otherVoices) throws IOException {
        this(bundleDir, voiceModel, lexicon, espeakDir, otherVoices, NATIVE_VAD_OPS);
    }

    InferenceSession(File bundleDir, File voiceModel, File lexicon, File espeakDir,
            java.util.Map<String, File> otherVoices, VadOps vadOps) throws IOException {
        this.bundleDir = bundleDir.getCanonicalFile();
        if (!this.bundleDir.isDirectory()) throw new IOException("Missing inference bundle");
        this.voiceModel = voiceModel;
        this.lexicon = lexicon;
        this.espeakDir = espeakDir;
        this.otherVoices = new java.util.TreeMap<>(otherVoices);
        this.otherVoices.remove("en");
        this.vadOps = vadOps;
    }

    /** The languages speech output can speak: "en" first, then the bundle's other voices. */
    public java.util.List<String> speechLanguages() {
        java.util.List<String> out = new ArrayList<>();
        out.add("en");
        out.addAll(otherVoices.keySet());
        return out;
    }

    /**
     * A call's admission, taken before it waits for this session: the session
     * generation and, for a client's call, that client's own.
     */
    private final class Admission {
        final Client client;
        final long scoped;
        final long session;

        Admission(Client client) {
            this.client = client;
            this.scoped = client == null ? 0L : client.epoch.get();
            this.session = generation.get();
        }

        boolean current() {
            return generation.get() == session && (client == null || client.epoch.get() == scoped);
        }
    }

    /**
     * Caller holds this session's lock. Marks the running client, so only its own
     * cancel interrupts the native call, and its hold on the models while it is
     * still admitted.
     */
    private void begin(Admission admitted) {
        // A PCM callback reentering on the stream's own thread must not replace the running marker.
        if (streamingThread == Thread.currentThread()) throw new IllegalStateException("Cannot reenter inference from PCM callback");
        Client client = admitted.client;
        if (client != null) {
            synchronized (clientsLock) {
                if (!client.holding && admitted.current()) {
                    client.holding = true;
                    holders++;
                }
            }
        }
        synchronized (runningLock) {
            running = client;
        }
    }

    private void end() {
        synchronized (runningLock) {
            running = null;
        }
    }

    private long acquire(Admission admitted) {
        if (streamingThread == Thread.currentThread()) throw new IllegalStateException("Cannot reenter inference from PCM callback");
        if (closed) throw new IllegalStateException("Inference session closed");
        if (!admitted.current()) throw new CancellationException();
        if (context == 0L) {
            context = VoiceNative.nativeContextCreate(bundleDir.getAbsolutePath());
            if (context == 0L) throw new IllegalStateException("Inference context creation failed");
        }
        return context;
    }

    private ParadeeVoice voice(Admission admitted) throws IOException {
        long ctx = acquire(admitted);
        if (voice == null) {
            ParadeeVoice.ensureDefaultThreadCount();
            voice = ranged(new ParadeeVoice(voiceModel, lexicon, espeakDir, ctx), "en");
        }
        checkGeneration(admitted);
        return voice;
    }

    /** The voice for `language` (null or "en": the English voice); loads it into its slot on first use. */
    private ParadeeVoice voice(Admission admitted, String language) throws IOException {
        if (language == null || "en".equals(language)) return voice(admitted);
        File model = otherVoices.get(language);
        if (model == null) throw new IllegalArgumentException("No " + language + " speech voice in this bundle");
        long ctx = acquire(admitted);
        ParadeeVoice other = loadedOther.get(language);
        if (other == null) {
            ParadeeVoice.ensureDefaultThreadCount();
            other = ranged(new ParadeeVoice(model, null, espeakDir, language, ctx), language);
            loadedOther.put(language, other);
        }
        checkGeneration(admitted);
        return other;
    }

    /** Caller holds this session's lock. Applies the language's speed range; a refused range fails the load. */
    private ParadeeVoice ranged(ParadeeVoice loaded, String language) {
        float[] range = speedRanges.get(language);
        if (range == null) return loaded;
        try {
            loaded.speedRange(range[0], range[1]);
            return loaded;
        } catch (RuntimeException failure) {
            loaded.close();
            throw failure;
        }
    }

    /**
     * Sets the speed range of the voice for {@code language} (one of
     * {@link #speechLanguages}), as {@link ParadeeVoice#speedRange} does. The
     * session keeps it and applies it each time it loads that voice, so it
     * survives {@link #trimMemory} and {@link Client#release}; a loaded voice
     * takes it at once. It applies to every client. Waits for a running call.
     */
    public void speedRange(String language, float min, float max) {
        if (!speechLanguages().contains(language)) throw new IllegalArgumentException("No " + language + " speech voice in this bundle");
        ParadeeVoice.checkSpeedRange(min, max);
        synchronized (this) {
            if (closed) throw new IllegalStateException("Inference session closed");
            ParadeeVoice loaded = "en".equals(language) ? voice : loadedOther.get(language);
            if (loaded != null) loaded.speedRange(min, max);
            speedRanges.put(language, new float[] {min, max});
        }
    }

    private NativeAsr asr(Admission admitted) throws IOException {
        long ctx = acquire(admitted);
        if (asr == null) asr = new NativeAsr(bundleDir, ctx);
        checkGeneration(admitted);
        return asr;
    }

    /**
     * A new consumer of this session. Use one per independent owner of speech or
     * inference work; a closed session refuses new clients.
     */
    public Client client() {
        if (closed) throw new IllegalStateException("Inference session closed");
        return new Client();
    }

    /** True once {@link #close} began; a closed session never reopens. */
    public boolean isClosed() {
        return closed;
    }

    /** Native Silero VAD is compiled in. Loads the library; opens no context or model. */
    public boolean vadSupported() {
        if (closed) throw new IllegalStateException("Inference session closed");
        return vadOps.supported();
    }

    /**
     * Reports whether Silero VAD is usable in this session without constructing and tearing down a
     * native detector on repeated status probes. The first successful probe warms and retains one
     * standby handle so the next {@link #openVad} reuses it directly.
     */
    public boolean vadAvailable() {
        synchronized (vadLock) {
            if (closed) return false;
            if (vadVerified) return true;
            if (!vadOps.supported()) return false;
            if (vadContext == 0L) {
                vadContext = vadOps.createContext(bundleDir.getAbsolutePath());
                if (vadContext == 0L) return false;
            }
            if (standbyVad == 0L && vads.isEmpty()) {
                long handle = vadOps.open(vadContext);
                if (handle == 0L) return false;
                standbyVad = handle;
            }
            vadVerified = true;
            return true;
        }
    }

    /**
     * Opens one Silero VAD detector (16 kHz mono, one probability per 512-sample
     * window) from the bundle's {@code vad/} model. It never waits for the speech
     * lock and is not fenced by {@link #cancel}. {@link #trimMemory} keeps open
     * detectors; {@link #close} retires them, after which they throw.
     */
    public Vad openVad() {
        synchronized (vadLock) {
            if (closed) throw new IllegalStateException("Inference session closed");
            long handle = standbyVad;
            if (handle != 0L) {
                standbyVad = 0L;
            } else {
                if (!vadOps.supported()) throw new IllegalStateException("VAD unavailable");
                if (vadContext == 0L) {
                    vadContext = vadOps.createContext(bundleDir.getAbsolutePath());
                    if (vadContext == 0L) throw new IllegalStateException("VAD context creation failed");
                }
                handle = vadOps.open(vadContext);
                if (handle == 0L) throw new IllegalStateException("VAD unavailable");
            }
            vadVerified = true;
            Vad vad = new Vad(handle);
            vads.add(vad);
            return vad;
        }
    }

    /** Samples in one VAD window at 16 kHz (32 ms). */
    public static final int VAD_WINDOW = 512;

    /** One detector. Calls are serialized on the detector; close may come from any thread. */
    public final class Vad implements AutoCloseable {
        private long handle; // Guarded by this.
        private Vad(long handle) { this.handle = handle; }

        /** One speech probability per complete {@link #VAD_WINDOW}-sample window. */
        public synchronized float[] process(float[] pcm16kMono) {
            if (handle == 0L) throw new IllegalStateException("VAD closed");
            if (pcm16kMono == null || pcm16kMono.length == 0 || pcm16kMono.length % VAD_WINDOW != 0) {
                throw new IllegalArgumentException("Expected complete 512-sample windows");
            }
            return vadOps.processBatch(handle, pcm16kMono);
        }

        /** Clears the recurrent state at an utterance boundary. */
        public synchronized void reset() {
            if (handle == 0L) throw new IllegalStateException("VAD closed");
            vadOps.reset(handle);
        }

        /** Idempotent. Waits for a window in progress. */
        @Override
        public void close() {
            synchronized (this) {
                if (handle == 0L) return;
                vadOps.close(handle);
                handle = 0L;
            }
            retire(this);
        }
    }

    private void retire(Vad vad) {
        synchronized (vadLock) {
            vads.remove(vad);
            if (closed && vads.isEmpty()) releaseVadContext();
        }
    }

    /** Caller holds vadLock; closes any idle standby detector and frees the context when no detector remains open. */
    private void releaseVadContext() {
        if (standbyVad != 0L) {
            vadOps.close(standbyVad);
            standbyVad = 0L;
        }
        if (vadContext != 0L && vads.isEmpty()) {
            vadOps.destroyContext(vadContext);
            vadContext = 0L;
            vadVerified = false;
        }
    }

    /** Query engine support without opening a context or loading voice weights. */
    public boolean supportsStreaming() {
        if (closed) throw new IllegalStateException("Inference session closed");
        return VoiceNative.nativeParadeeStreamSupported() == 1;
    }

    /** Explicitly prepare speech output and recognition for a readiness check. */
    public void prepareSpeech() throws IOException {
        prepareSpeech(new Admission(null));
    }

    private void prepareSpeech(Admission admitted) throws IOException {
        synchronized (this) {
            begin(admitted);
            try {
                voice(admitted);
                asr(admitted);
                checkGeneration(admitted);
            } finally {
                end();
            }
        }
    }

    /** Loads only the voice for {@code language} (null or "en": the English voice), for a readiness check. */
    public void prepareVoice(String language) throws IOException {
        prepareVoice(new Admission(null), language);
    }

    private void prepareVoice(Admission admitted, String language) throws IOException {
        synchronized (this) {
            begin(admitted);
            try {
                voice(admitted, language);
                checkGeneration(admitted);
            } finally {
                end();
            }
        }
    }

    /** Loads only speech recognition, for a readiness check. */
    public void prepareRecognition() throws IOException {
        prepareRecognition(new Admission(null));
    }

    private void prepareRecognition(Admission admitted) throws IOException {
        synchronized (this) {
            begin(admitted);
            try {
                asr(admitted);
                checkGeneration(admitted);
            } finally {
                end();
            }
        }
    }

    /** Observe loaded speech output without creating a context or loading models. */
    public boolean isSpeechLoaded() {
        return !closed && voice != null;
    }

    /** Load only speech output, if needed, and return its actual sample rate. */
    public int speechSampleRate() throws IOException {
        return speechSampleRate(new Admission(null));
    }

    private int speechSampleRate(Admission admitted) throws IOException {
        synchronized (this) {
            begin(admitted);
            try {
                int sampleRate = voice(admitted).sampleRate();
                checkGeneration(admitted);
                return sampleRate;
            } finally {
                end();
            }
        }
    }

    public ParadeeVoice.Audio synthesize(String text, float speed) throws IOException {
        return synthesize(new Admission(null), text, speed, null);
    }

    /** Speaks `text` in `language` (one of {@link #speechLanguages}). */
    public ParadeeVoice.Audio synthesize(String text, float speed, String language) throws IOException {
        return synthesize(new Admission(null), text, speed, language);
    }

    private ParadeeVoice.Audio synthesize(Admission admitted, String text, float speed, String language) throws IOException {
        synchronized (this) {
            begin(admitted);
            try {
                ParadeeVoice.Audio result = voice(admitted, language).synthesize(text, speed);
                checkGeneration(admitted);
                return result;
            } finally {
                end();
            }
        }
    }

    public void synthesizeStream(String text, float speed, ParadeeVoice.PcmSink sink) throws IOException {
        synthesizeStream(new Admission(null), text, speed, null, sink);
    }

    /** Streams `text` spoken in `language` (one of {@link #speechLanguages}). */
    public void synthesizeStream(String text, float speed, String language, ParadeeVoice.PcmSink sink) throws IOException {
        synthesizeStream(new Admission(null), text, speed, language, sink);
    }

    private void synthesizeStream(Admission admitted, String text, float speed, String language,
            ParadeeVoice.PcmSink sink) throws IOException {
        synchronized (this) {
            begin(admitted);
            try {
                ParadeeVoice backend = voice(admitted, language);
                streamingThread = Thread.currentThread();
                try {
                    backend.synthesizeStream(text, speed, sink);
                    checkGeneration(admitted);
                } finally {
                    streamingThread = null;
                }
            } finally {
                end();
            }
        }
    }

    public String transcribe(float[] pcm16kMono) throws IOException {
        return transcribe(new Admission(null), pcm16kMono);
    }

    private String transcribe(Admission admitted, float[] pcm16kMono) throws IOException {
        synchronized (this) {
            begin(admitted);
            try {
                String text = asr(admitted).transcribe(pcm16kMono);
                checkGeneration(admitted);
                return text;
            } finally {
                end();
            }
        }
    }

    public NativeAsr.Stream openTranscriptionStream(int sampleRate) throws IOException {
        return openTranscriptionStream(new Admission(null), sampleRate);
    }

    private NativeAsr.Stream openTranscriptionStream(Admission admitted, int sampleRate) throws IOException {
        synchronized (this) {
            begin(admitted);
            try {
                return asr(admitted).openStream(sampleRate);
            } finally {
                end();
            }
        }
    }

    /** The bundle must contain a text model supported by libelizainference. */
    public TextStream openTextStream(String prompt, int maxTokens) {
        return openTextStream(new Admission(null), prompt, maxTokens);
    }

    private TextStream openTextStream(Admission admitted, String prompt, int maxTokens) {
        if (prompt == null || maxTokens <= 0) throw new IllegalArgumentException("Expected prompt and positive maxTokens");
        synchronized (this) {
            begin(admitted);
            try {
                long ctx = acquire(admitted);
                long stream = VoiceNative.nativeLlmStreamOpen(ctx, maxTokens, 0f, 1f, 1, -1, "");
                if (stream == 0L) throw new IllegalStateException("Text stream creation failed");
                try {
                    int[] tokens = VoiceNative.nativeTokenizeUtf8(ctx, prompt.getBytes(StandardCharsets.UTF_8));
                    VoiceNative.nativeLlmStreamPrefill(stream, tokens);
                    checkGeneration(admitted);
                    TextStream result = new TextStream(stream, admitted);
                    textStreams.add(result);
                    return result;
                } catch (RuntimeException failure) {
                    VoiceNative.nativeLlmStreamClose(stream);
                    throw failure;
                }
            } finally {
                end();
            }
        }
    }

    /** Native JSON decode steps ({text, done, nout}); close after the final step. */
    public final class TextStream implements AutoCloseable {
        private long handle;
        private final Admission admitted;
        private TextStream(long handle, Admission admitted) { this.handle = handle; this.admitted = admitted; }
        public String next() {
            synchronized (InferenceSession.this) {
                if (handle == 0L) throw new IllegalStateException("Text stream closed");
                checkGeneration(admitted);
                String result = VoiceNative.nativeLlmStreamNext(handle, 1);
                checkGeneration(admitted);
                return result;
            }
        }
        @Override public void close() {
            synchronized (InferenceSession.this) {
                if (handle != 0L) { VoiceNative.nativeLlmStreamClose(handle); handle = 0L; }
                textStreams.remove(this);
            }
        }
    }

    /** No text truncation or implicit added-token parsing. */
    public float[] embed(String text, int pooling) {
        return embed(new Admission(null), text, pooling);
    }

    private float[] embed(Admission admitted, String text, int pooling) {
        if (text == null) throw new IllegalArgumentException("Expected text");
        synchronized (this) {
            begin(admitted);
            try {
                float[] result = VoiceNative.nativeEmbedWithOptionsUtf8(
                        acquire(admitted), text.getBytes(StandardCharsets.UTF_8), pooling, false);
                checkGeneration(admitted);
                return result;
            } finally {
                end();
            }
        }
    }

    private void checkGeneration(Admission admitted) {
        if (!admitted.current()) throw new CancellationException();
    }

    /**
     * Interrupt every caller's speech/ASR natively and text at its next decode
     * step, clients included. A client cancels only its own calls with
     * {@link Client#cancel}.
     */
    public void cancel() {
        generation.incrementAndGet();
        ParadeeVoice currentVoice = voice;
        NativeAsr currentAsr = asr;
        if (currentVoice != null) currentVoice.cancel();
        for (ParadeeVoice other : loadedOther.values()) other.cancel();
        if (currentAsr != null) currentAsr.cancel();
    }

    /**
     * Cancel every caller, wait for active calls and streams to retire, then free
     * the shared context. Open VAD detectors stay usable; an idle VAD context is
     * freed too. A client releases only its own hold with {@link Client#release}.
     */
    public void trimMemory() {
        if (streamingThread == Thread.currentThread()) throw new IllegalStateException("Cannot trim inference from PCM callback");
        cancel();
        synchronized (this) {
            freeModels();
        }
        synchronized (vadLock) {
            releaseVadContext();
        }
    }

    private void freeModels() {
        for (TextStream stream : new ArrayList<>(textStreams)) stream.close();
        if (voice != null) { voice.close(); voice = null; }
        for (ParadeeVoice other : loadedOther.values()) other.close();
        loadedOther.clear();
        if (asr != null) { asr.close(); asr = null; }
        if (context != 0L) {
            VoiceNative.nativeContextDestroy(context);
            context = 0L;
        }
    }

    /**
     * One consumer of a session that other consumers may share. Its calls are the
     * session's calls, serialized with every other caller. {@link #cancel} fences
     * only this client's calls (the one running and any waiting for the session)
     * and interrupts the native call only while it is this client's.
     * {@link #release} cancels this client's calls and drops its hold on the
     * models; they are freed once no client holds them, so one consumer's idle or
     * memory-pressure release never cancels or unloads another consumer's work.
     */
    public final class Client {
        private final AtomicLong epoch = new AtomicLong();
        private boolean holding; // Guarded by clientsLock.

        private Client() {}

        /** The session this client uses. */
        public InferenceSession session() { return InferenceSession.this; }

        public boolean supportsStreaming() { return InferenceSession.this.supportsStreaming(); }

        public boolean isSpeechLoaded() { return InferenceSession.this.isSpeechLoaded(); }

        public void prepareSpeech() throws IOException { InferenceSession.this.prepareSpeech(new Admission(this)); }

        public void prepareVoice(String language) throws IOException { InferenceSession.this.prepareVoice(new Admission(this), language); }

        public void prepareRecognition() throws IOException { InferenceSession.this.prepareRecognition(new Admission(this)); }

        public int speechSampleRate() throws IOException { return InferenceSession.this.speechSampleRate(new Admission(this)); }

        public ParadeeVoice.Audio synthesize(String text, float speed) throws IOException {
            return InferenceSession.this.synthesize(new Admission(this), text, speed, null);
        }

        public ParadeeVoice.Audio synthesize(String text, float speed, String language) throws IOException {
            return InferenceSession.this.synthesize(new Admission(this), text, speed, language);
        }

        public void synthesizeStream(String text, float speed, ParadeeVoice.PcmSink sink) throws IOException {
            InferenceSession.this.synthesizeStream(new Admission(this), text, speed, null, sink);
        }

        public void synthesizeStream(String text, float speed, String language, ParadeeVoice.PcmSink sink)
                throws IOException {
            InferenceSession.this.synthesizeStream(new Admission(this), text, speed, language, sink);
        }

        public java.util.List<String> speechLanguages() { return InferenceSession.this.speechLanguages(); }

        public String transcribe(float[] pcm16kMono) throws IOException {
            return InferenceSession.this.transcribe(new Admission(this), pcm16kMono);
        }

        public NativeAsr.Stream openTranscriptionStream(int sampleRate) throws IOException {
            return InferenceSession.this.openTranscriptionStream(new Admission(this), sampleRate);
        }

        public TextStream openTextStream(String prompt, int maxTokens) {
            return InferenceSession.this.openTextStream(new Admission(this), prompt, maxTokens);
        }

        public float[] embed(String text, int pooling) {
            return InferenceSession.this.embed(new Admission(this), text, pooling);
        }

        /** Fence this client's calls; safe from any thread, including a PCM callback. */
        public void cancel() {
            epoch.incrementAndGet();
            synchronized (runningLock) {
                if (running != this) return;
                ParadeeVoice currentVoice = voice;
                NativeAsr currentAsr = asr;
                if (currentVoice != null) currentVoice.cancel();
                for (ParadeeVoice other : loadedOther.values()) other.cancel();
                if (currentAsr != null) currentAsr.cancel();
            }
        }

        /**
         * Cancel this client's calls and drop its hold on the models. The last
         * holder's release waits for active calls, then frees the models and an
         * idle VAD context; the next call loads them again.
         */
        public void release() {
            if (streamingThread == Thread.currentThread()) throw new IllegalStateException("Cannot release inference from PCM callback");
            cancel();
            synchronized (clientsLock) {
                if (holding) {
                    holding = false;
                    holders--;
                }
                if (holders > 0) return;
            }
            synchronized (InferenceSession.this) {
                // A client that began a call meanwhile holds the models again.
                synchronized (clientsLock) {
                    if (holders > 0) return;
                }
                freeModels();
            }
            synchronized (vadLock) {
                releaseVadContext();
            }
        }
    }

    @Override
    public void close() {
        if (streamingThread == Thread.currentThread()) throw new IllegalStateException("Cannot close inference from PCM callback");
        closed = true;
        trimMemory();
        List<Vad> open;
        synchronized (vadLock) {
            open = new ArrayList<>(vads);
        }
        for (Vad vad : open) vad.close();
        synchronized (vadLock) {
            releaseVadContext();
        }
    }
}
