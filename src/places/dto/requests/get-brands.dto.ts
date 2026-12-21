import { ApiProperty, ApiPropertyOptional } from '@nestjs/swagger';
import { Transform } from 'class-transformer';
import { IsNumber, IsOptional, IsString, MaxLength, Min, MinLength, ValidateIf } from 'class-validator';
import { GetByLocationDto } from '../../../common/dto/requests/get-by-location.dto';

export class GetBrandsDto extends GetByLocationDto{

  @ApiPropertyOptional({
    description: 'Category names, comma-separated, as for GET /places. A request whose names are all unknown gets a 400 that suggests the right names.',
    example: ['restaurant', 'cafe'],
    type: [String],
  })
  @IsOptional()
  @Transform(({ value }) => String(value).split(',').map((s) => s.trim()).filter(Boolean))
  @IsString({ each: true })
  categories?: string[]; // Array of category names
}
