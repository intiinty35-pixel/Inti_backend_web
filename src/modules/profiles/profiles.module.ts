import { Module } from "@nestjs/common";
import { ProfilesController } from "./profiles.controller";
import { AuthModule } from "../auth/auth.module";
import { StorageModule } from "../../infrastructure/storage/storage.module";

@Module({ imports: [AuthModule, StorageModule], controllers: [ProfilesController] })
export class ProfilesModule {}
