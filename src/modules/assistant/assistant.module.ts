import { Module } from "@nestjs/common";
import { PropertiesModule } from "../properties/properties.module";
import { AssistantController } from "./assistant.controller";
import { AssistantService } from "./assistant.service";

@Module({
  imports: [PropertiesModule],
  controllers: [AssistantController],
  providers: [AssistantService],
})
export class AssistantModule {}
