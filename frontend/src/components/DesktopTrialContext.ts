import { createContext } from 'react';

// 与弹窗组件分开，保存界面代码触发热更新时，保留主窗口和会话使用的同一上下文。
export const DesktopTrialContext = createContext<((origin: HTMLElement) => void) | null>(null);
export const inDesktopTrial = import.meta.env.VITE_AWU_DESKTOP_TRIAL === '1';
// 同窗开发版沿用正常登录和后端。独立测试窗口仍由旧标记单独识别。
export const inSessionDevelopment = import.meta.env.VITE_AWU_SESSION_SWITCH === '1';
