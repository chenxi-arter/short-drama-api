import { Module } from '@nestjs/common';
import { TypeOrmModule } from '@nestjs/typeorm';

import { DramaReportService } from './drama-report/report.service';
import { DramaReportController } from './drama-report/report.controller';

// Entities
import { User } from '../user/entity/user.entity';
import { Banner } from '../video/entity/banner.entity';
import { Category } from '../video/entity/category.entity';
import { Series } from '../video/entity/series.entity';
import { Episode } from '../video/entity/episode.entity';
import { EpisodeUrl } from '../video/entity/episode-url.entity';
import { RefreshToken } from '../auth/entity/refresh-token.entity';
import { Comment } from '../video/entity/comment.entity';
import { WatchProgress } from '../video/entity/watch-progress.entity';
import { WatchLog } from '../video/entity/watch-log.entity';
import { BrowseHistory } from '../video/entity/browse-history.entity';
import { EpisodeReaction } from '../video/entity/episode-reaction.entity';
import { Favorite } from '../user/entity/favorite.entity';
import { UserOnlineDaily } from '../user/entity/user-online-daily.entity';
import { FilterOption } from '../video/entity/filter-option.entity';

// Controllers
import { AdminUsersController, AdminBannersController, AdminEpisodesController } from './controllers';
import { AdminCategoriesController } from './controllers/admin-categories.controller';
import { AdminOptionsController } from './controllers/admin-options.controller';
import { IngestController } from './controllers/ingest.controller';
import { TestIngestController } from './controllers/test-ingest.controller';
import { AdminSeriesController } from './controllers/admin-series.controller';
import { AdminDashboardController } from './controllers/admin-dashboard.controller';
import { SeriesValidationController } from './controllers/series-validation.controller';
import { AdminExportController } from './controllers/admin-export.controller';
import { AdminAuthController } from './controllers/admin-auth.controller';

// Modules
import { VideoModule } from '../video/video.module';
import { CoreModule } from '../core/core.module';
import { AdvertisingModule } from '../advertising/advertising.module';
import { AdminAuthModule } from './admin-auth.module';

// Services
import { AnalyticsService } from './services/analytics.service';
import { WatchLogService } from '../video/services/watch-log.service';
import { WatchLogsCleanupService } from '../video/services/watch-logs-cleanup.service';
import { ExportOptimizationService } from './services/export-optimization.service';
import { DauService } from './services/dau.service';
import { GuestPurgeStatsService } from './services/guest-purge-stats.service';
import { GuestRetentionService } from './services/guest-retention.service';

@Module({
  imports: [
    VideoModule,
    CoreModule,
    AdvertisingModule,
    AdminAuthModule,
    TypeOrmModule.forFeature([
      User,
      Banner,
      Series,
      Episode,
      EpisodeUrl,
      RefreshToken,
      Comment,
      WatchProgress,
      WatchLog,
      BrowseHistory,
      Category,
      EpisodeReaction,
      Favorite,
      UserOnlineDaily,
      FilterOption,
    ])
  ],
  controllers: [
    DramaReportController,
    AdminAuthController,
    AdminUsersController,
    AdminBannersController,
    AdminCategoriesController,
    AdminOptionsController,
    AdminEpisodesController,
    AdminSeriesController,
    AdminDashboardController,
    SeriesValidationController,
    AdminExportController,
    // 从 video/controllers 归并的管理端路由
    IngestController,
    TestIngestController,
  ],
  providers: [
    DramaReportService,
    AnalyticsService,
    WatchLogService,
    WatchLogsCleanupService,
    ExportOptimizationService,
    DauService,
    GuestRetentionService,
    GuestPurgeStatsService,
  ],
})
export class AdminModule {}


