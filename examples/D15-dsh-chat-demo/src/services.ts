/**
 * services.ts —— 一次导入所有服务的 Context 类型增强。
 *
 * cordis 的服务声明是 declare module '@deepseek-ai/cordis' { interface Context { ... } }
 * 的形式，只有 import 了那个包，TypeScript 才能看到 ctx.xxx。运行时由
 * cordis.patch.yml 提供，编译期由这一个文件集中引入，避免每个文件各写一遍。
 *
 * 出题意图：点明「运行时与编译期是两套来源」——服务在盘上由装配清单提供，
 *   在类型层面由这一串 import 提供；少一个 import 就少一个 ctx.xxx，
 *   而运行时那棵树可能照样是全的（症状：类型报错、服务却在场）。
 * 知识点锚点：[K4] 服务类型增强集中在一处
 *
 * @module dsh-chat-demo/services
 */
// [K4] 每个 import 做同一件事：把该包的 declare module 声明带进编译期，
// 于是 ctx.llm / ctx.sessionQuery / ctx.tools 这些成员在类型层面才可见。
import '@deepseek-ai/dsh-llm'
import '@deepseek-ai/dsh-session'
import '@deepseek-ai/dsh-session-query'
import '@deepseek-ai/dsh-session-projection'
import '@deepseek-ai/dsh-tools'
import '@deepseek-ai/dsh-agent'
import '@deepseek-ai/dsh-agent-loop'
import '@deepseek-ai/dsh-system-prompt'
import '@deepseek-ai/dsh-token-meter'
import '@deepseek-ai/dsh-user-approval'
import '@deepseek-ai/dsh-user-questions'
import '@deepseek-ai/dsh-commands'
import '@deepseek-ai/dsh-storage'
import '@deepseek-ai/dsh-storage-domain'
import '@deepseek-ai/dsh-credentials'
import '@deepseek-ai/dsh-skill'
import '@deepseek-ai/dsh-subagent'
import '@deepseek-ai/dsh-jobs'
import '@deepseek-ai/dsh-goal'
import '@deepseek-ai/dsh-workflow'
import '@deepseek-ai/dsh-sandbox'
import '@deepseek-ai/dsh-invariants'
import '@deepseek-ai/dsh-plan-mode'
import '@deepseek-ai/dsh-message-feedback'
import '@deepseek-ai/dsh-session-title'
import '@deepseek-ai/dsh-session-projection-cache'
import '@deepseek-ai/dsh-session-turn-outline'
