import { defineConfig } from 'vitest/config';

// 全部测试离线可跑：不访问网络、不访问 opencode（core/config 层硬约束）
export default defineConfig({
  test: {
    include: ['tests/**/*.test.ts'],
  },
});
