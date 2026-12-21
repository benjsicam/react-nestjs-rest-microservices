import { join } from 'path'
import { Module, forwardRef } from '@nestjs/common'
import { ConfigModule, ConfigService } from '@nestjs/config'
import { ClientProxyFactory, Transport, ClientGrpcProxy } from '@nestjs/microservices'

import { PostsController } from './posts.controller'

import { UtilsModule } from '../utils/utils.module'
import { grpcChannelOptions } from '../grpc/client-options'
import { ExpandModule } from '../expand/expand.module'
import { CommentsModule } from '../comments/comments.module'
import { CommonsModule } from '../commons/commons.module'
import { HttpModule } from '../http/http.module'
import { ENV } from '../commons/env.constants'
import { POSTS_SERVICE_CLIENT, POST_PACKAGE } from './posts.constants'

@Module({
  imports: [ConfigModule, CommonsModule, HttpModule, UtilsModule, forwardRef(() => ExpandModule), forwardRef(() => CommentsModule)],
  controllers: [PostsController],
  providers: [
    {
      provide: POSTS_SERVICE_CLIENT,
      useFactory: (configService: ConfigService): ClientGrpcProxy => {
        return ClientProxyFactory.create({
          transport: Transport.GRPC,
          options: {
            url: configService.get<string>(ENV.POSTS_SVC_URL),
            package: POST_PACKAGE,
            protoPath: join(__dirname, '../_proto/post.proto'),
            loader: {
              keepCase: true,
              enums: String,
              oneofs: true,
              arrays: true
            },
            channelOptions: grpcChannelOptions(configService.get<string>(ENV.GRPC_TIMEOUT_MS))
          }
        })
      },
      inject: [ConfigService]
    }
  ],
  exports: [POSTS_SERVICE_CLIENT]
})
export class PostsModule {}
