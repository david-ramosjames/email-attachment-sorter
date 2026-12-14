import type OpenAI from 'openai';
import { logger } from '../utils/logger.js';

type Request = OpenAI.Chat.ChatCompletionCreateParamsNonStreaming;
type Role = 'text' | 'medical' | 'vision' | 'explicit';
const overrides = {
  text: 'SORTER_MODEL',
  medical: 'SORTER_MEDICAL_MODEL',
  vision: 'SORTER_VISION_MODEL'
};

function settings(input: Request, model: string): Request {
  if (!model.startsWith('gpt-6')) return model === input.model ? input : { ...input, model };
  const { temperature, max_tokens, ...rest } = input;
  return {
    ...rest, model,
    ...(max_tokens === undefined ? {} : { max_completion_tokens: max_tokens }),
    reasoning_effort: 'none' as Request['reasoning_effort']
  };
}

// Only retry the model request. A failure must never replay a filing or approval.
export async function sorterCompletion(client: OpenAI, role: Role, input: Request) {
  const primary = role === 'explicit' ? undefined : process.env[overrides[role]]?.trim();
  const original = () => client.chat.completions.create(settings(input, input.model));
  if (!primary || primary === input.model) return original();

  try {
    const result = await client.chat.completions.create(settings(input, primary), {
      maxRetries: 0, timeout: 60000
    });
    const choice = result.choices[0];
    if (choice?.message.refusal || choice?.finish_reason === 'content_filter') {
      return result;
    }
    const body = choice?.message.content?.trim();
    if (choice?.finish_reason !== 'stop' || !body) throw Error('Incomplete output');
    if (input.response_format?.type === 'json_schema' || input.response_format?.type === 'json_object') {
      const parsed = JSON.parse(body);
      if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) throw Error('Expected an object');
      const schema = input.response_format.type === 'json_schema' ? input.response_format.json_schema.schema : null;
      const keys = schema?.required;
      if (Array.isArray(keys) && keys.some(key => !Object.hasOwn(parsed, key))) throw Error('Missing fields');
    }
    return result;
  } catch {
    logger.warn('Sorter model unavailable or incomplete. Using configured fallback.', { role, primary, fallback: input.model });
    return original();
  }
}
