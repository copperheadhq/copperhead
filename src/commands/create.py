import click
from typing import Optional

@click.command()
@click.option('--name', required=True, help='Name of the copperhead instance')
@click.option('--config', help='Path to configuration file')
@click.option('--env', default='development', help='Environment (development/production)')
@click.option('--port', type=int, default=8080, help='Port to run on')
@click.pass_context
def create(ctx, name: str, config: Optional[str], env: str, port: int):
    """Create a new copperhead instance with the specified configuration."""
    
    # Input validation
    if not name:
        raise click.UsageError("'name' is a required parameter. Usage: copperhead create --name <instance_name>")
    
    if len(name.strip()) == 0:
        raise click.UsageError("Instance name cannot be empty. Usage: copperhead create --name <instance_name>")
    
    if not name.replace('_', '').replace('-', '').isalnum():
        raise click.UsageError("Instance name can only contain alphanumeric characters, underscores, and hyphens")
    
    if env not in ['development', 'production']:
        raise click.UsageError(f"Invalid environment '{env}'. Must be 'development' or 'production'")
    
    if port < 1 or port > 65535:
        raise click.UsageError(f"Invalid port '{port}'. Must be between 1 and 65535")
    
    # Create the instance
    click.echo(f"Creating copperhead instance '{name}'...")
    click.echo(f"Environment: {env}")
    click.echo(f"Port: {port}")
    
    if config:
        click.echo(f"Config file: {config}")
    
    click.echo("Instance created successfully!")