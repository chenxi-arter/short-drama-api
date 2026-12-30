import {
  Body,
  Header,
  Controller,
  ForbiddenException,
  Get,
  Param,
  ParseIntPipe,
  Post,
  Query,
  Req,
  UseGuards,
} from '@nestjs/common';
import { AdminJwtAuthGuard } from '../guards/admin-jwt-auth.guard';
import { DramaReportService } from './report.service';

import type { PlanInput } from './automatic';
import type { SettingsInput } from './settings';
type AdminRequest = { admin?: { id: number } };
@UseGuards(AdminJwtAuthGuard)
@Controller('admin/drama-reports')
export class DramaReportController {
  constructor(private readonly reports: DramaReportService) {}
  @Get('settings')
  @Header('Cache-Control', 'no-store')
  settings(@Req() req: AdminRequest) {
    this.adminId(req);
    return this.reports.getSettings();
  }
  @Post('settings')
  @Header('Cache-Control', 'no-store')
  update(@Req() req: AdminRequest, @Body() body: SettingsInput) {
    return this.reports.saveSettings(body, this.adminId(req));
  }
  @Post('settings/test')
  test(@Req() req: AdminRequest) {
    this.adminId(req);
    return this.reports.testSettings();
  }
  @Get('automatic')
  @Header('Cache-Control', 'no-store')
  automatic(@Req() req: AdminRequest) {
    this.adminId(req);
    return this.reports.automatic();
  }
  @Post('automatic')
  changePlan(@Req() req: AdminRequest, @Body() input: PlanInput) {
    return this.reports.changePlan(input, this.adminId(req));
  }
  @Get()
  list(
    @Query('page') page: string,
    @Query('state') state: string,
    @Query('seriesId') id: string,
    @Query('view') view?: string,
    @Query('keyword') keyword?: string,
  ) {
    return this.reports.status(
      Math.min(10000000, Math.max(1, parseInt(page) || 1)),
      state || '',
      parseInt(id) || 0,
      view === 'manual'
        ? typeof keyword === 'string'
          ? keyword.trim().slice(0, 100)
          : ''
        : undefined,
    );
  }
  @Get(':id/history')
  history(@Param('id', ParseIntPipe) id: number) {
    return this.reports.history(id);
  }
  @Post(':id/upload')
  async upload(
    @Req() req: AdminRequest,
    @Param('id', ParseIntPipe) id: number,
    @Body('revision') revision: number,
  ) {
    this.adminId(req);
    const result = await this.reports.upload(id, revision);
    // 请求只等待持久化，分集上传在后台继续，定时器负责进程中断恢复。
    void this.reports.send();
    return result;
  }
  private adminId(req: AdminRequest) {
    if (!req.admin?.id) throw new ForbiddenException('请先登录管理端');
    return req.admin.id;
  }
}
