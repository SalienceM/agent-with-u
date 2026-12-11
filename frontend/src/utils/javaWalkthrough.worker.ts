import { analyzeJava, type WalkSource } from './javaWalkthrough';
import { compareJavaFlow } from './javaFlow';
import type { WalkReport } from './walkthroughStore';

self.onmessage = ({ data }: MessageEvent<WalkSource[] | Pick<WalkReport, 'base' | 'head'>>) => {
  try {
    if (Array.isArray(data)) self.postMessage({ analysis: analyzeJava(data) });
    else self.postMessage({ flow: compareJavaFlow(data.base, data.head) });
  }
  catch (error) { self.postMessage({ error: error instanceof Error ? error.message : 'Java 调用分析失败' }); }
};
