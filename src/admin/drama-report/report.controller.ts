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

import type { SettingsInput } from './settings';
type AdminRequest = { admin?: { role: string; id: number } };
@UseGuards(AdminJwtAuthGuard)
@Controller('admin/drama-reports')
export class DramaReportController {
  constructor(private readonly reports: DramaReportService) {}
  @Get('settings')
  @Header('Cache-Control', 'no-store')
  settings(@Req() req: AdminRequest) {
    this.check(req);
    return this.reports.getSettings();
  }
  @Post('settings')
  @Header('Cache-Control', 'no-store')
  update(@Req() req: AdminRequest, @Body() body: SettingsInput) {
    this.check(req);
    return this.reports.saveSettings(body, req.admin!.id);
  }
  @Post('settings/test')
  test(@Req() req: AdminRequest) {
    this.check(req);
    return this.reports.testSettings();
  }
  @Get()
  list(
    @Query('page') page: string,
    @Query('state') state: string,
    @Query('seriesId') id: string,
  ) {
    return this.reports.status(
      Math.min(10000000, Math.max(1, parseInt(page) || 1)),
      state || '',
      parseInt(id) || 0,
    );
  }
  @Get(':id/history')
  history(@Param('id', ParseIntPipe) id: number) {
    return this.reports.history(id);
  }
  @Post(':id/retry')
  retry(@Req() req: AdminRequest, @Param('id', ParseIntPipe) id: number) {
    this.check(req);
    return this.reports.retry(id);
  }
  @Post('resume')
  resume(@Req() req: AdminRequest) {
    this.check(req);
    return this.reports.resume();
  }
  private check(req: AdminRequest) {
    if (req.admin?.role !== 'super_admin')
      throw new ForbiddenException('仅超级管理员可操作');
  }
}
