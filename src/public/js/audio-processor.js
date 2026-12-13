class AudioProcessor extends AudioWorkletProcessor {
  constructor() {
    super();
    this.bufferSize = 2048; // About 128ms at 16kHz
    this.buffer = new Int16Array(this.bufferSize);
    this.offset = 0;
    
    // For downsampling, we keep a fractional index
    this.readOffset = 0; 
  }

  process(inputs, outputs, parameters) {
    const input = inputs[0];
    if (input && input[0]) {
      const channelData = input[0];
      // The browser's native sample rate is likely 48000 or 44100
      // We want to downsample to 16000
      const sampleRateRatio = sampleRate / 16000;
      
      while (this.readOffset < channelData.length) {
        // Simple decimation (drop samples) - good enough for voice
        const s = Math.max(-1, Math.min(1, channelData[Math.floor(this.readOffset)]));
        this.buffer[this.offset++] = s < 0 ? s * 0x8000 : s * 0x7FFF;
        this.readOffset += sampleRateRatio;
        
        if (this.offset >= this.bufferSize) {
          this.port.postMessage(this.buffer);
          this.offset = 0;
          this.buffer = new Int16Array(this.bufferSize);
        }
      }
      // Keep remainder for next block
      this.readOffset -= channelData.length;
    }
    return true;
  }
}

registerProcessor('audio-processor', AudioProcessor);
