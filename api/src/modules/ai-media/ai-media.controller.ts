import { Controller, Get, Param, Query, Res, ForbiddenException, NotFoundException } from '@nestjs/common';
import { Response } from 'express';
import fs from 'fs';
import { AiMediaService } from '../../common/ai-media';

/**
 * AI 生成媒体的预览 / 无水印下载。
 * 该路径在 AuthGuard 里放行（<img>/<video>/<a download> 不会带 Authorization 头），
 * 但必须带服务端 HMAC 签名 + 过期时间：签名由 chat 接口随 media 一起下发，无法伪造或改参数。
 * 保存的是上游返回的原始字节，系统不压缩、不叠加水印；原始生成时是否带「AI 生成」水印由上游决定。
 */
@Controller('api/ai-media')
export class AiMediaController {
  constructor(private readonly media: AiMediaService) {}

  @Get('file/:id')
  file(
    @Param('id') id: string,
    @Query('exp') exp: string,
    @Query('sig') sig: string,
    @Query('dl') dl: string,
    @Res() res: Response,
  ) {
    const download = dl === '1';
    if (!this.media.verify(id, Number(exp), String(sig || ''), download)) {
      throw new ForbiddenException('预览链接无效或已过期，请重新生成该内容');
    }
    const meta = this.media.describe(id);
    if (!meta) throw new NotFoundException('文件已被清理（缓存保留 30 天），请重新生成');
    const ascii = `ai_media_${meta.id.slice(0, 8)}.${meta.filename.split('.').pop() || 'jpeg'}`;
    res.setHeader('Content-Type', meta.mime);
    res.setHeader('Content-Length', String(meta.size));
    res.setHeader('Cache-Control', 'private, max-age=86400');
    res.setHeader('X-Content-Type-Options', 'nosniff');
    res.setHeader('Content-Disposition',
      `${download ? 'attachment' : 'inline'}; filename="${ascii}"; filename*=UTF-8''${encodeURIComponent(meta.filename)}`);
    fs.createReadStream(meta.file).pipe(res);
  }
}
