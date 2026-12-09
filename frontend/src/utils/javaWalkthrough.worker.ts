import { analyzeJava, type WalkSource } from './javaWalkthrough';

self.onmessage = ({ data }: MessageEvent<WalkSource[]>) => {
  try { self.postMessage({ analysis: analyzeJava(data) }); }
  catch (error) { self.postMessage({ error: error instanceof Error ? error.message : 'Java 调用分析失败' }); }
};
