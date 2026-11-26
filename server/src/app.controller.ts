import { Controller, Get } from '@nestjs/common';

@Controller()
export class AppController {
  @Get()
  getInfo() {
    return {
      name: 'sprout-server',
      version: '0.1.0',
      description: 'Sprout project workspace API',
      health: '/api/health',
    };
  }
}
