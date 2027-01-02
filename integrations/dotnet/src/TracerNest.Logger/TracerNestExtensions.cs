using Microsoft.AspNetCore.Builder;
using Microsoft.AspNetCore.Routing;
using Microsoft.Extensions.DependencyInjection;
using Microsoft.Extensions.DependencyInjection.Extensions;
using Microsoft.Extensions.Hosting;
using Microsoft.Extensions.Logging;
using TracerNest;
using TracerNest.Internal;

// Extension methods live in the framework's namespaces so they appear without extra using directives.
namespace Microsoft.Extensions.DependencyInjection
{
    /// <summary>Registers TracerNest services.</summary>
    public static class TracerNestServiceCollectionExtensions
    {
        /// <summary>Adds request capture, the logger provider, SQLite storage and the dashboard.</summary>
        /// <param name="services">The application's services.</param>
        /// <param name="configure">Optional callback that changes the default options.</param>
        /// <returns>The same service collection.</returns>
        public static IServiceCollection AddTracerNest(this IServiceCollection services, Action<TracerNestOptions>? configure = null)
        {
            var options = new TracerNestOptions();
            configure?.Invoke(options);
            return services.AddTracerNest(options);
        }

        /// <summary>Adds TracerNest using an existing options object.</summary>
        /// <param name="services">The application's services.</param>
        /// <param name="options">The options to use.</param>
        /// <returns>The same service collection.</returns>
        public static IServiceCollection AddTracerNest(this IServiceCollection services, TracerNestOptions options)
        {
            ArgumentNullException.ThrowIfNull(options);
            options.Validate();
            if (services.Any(s => s.ServiceType == typeof(TracerNestOptions)))
                throw new InvalidOperationException("AddTracerNest has already been called.");

            services.AddHttpContextAccessor();
            services.AddSingleton(options);
            services.AddSingleton<SqliteStore>();
            services.AddSingleton<MasterKey>();
            services.AddSingleton<Redactor>();
            services.AddSingleton<Retention>();
            services.AddSingleton<SseHub>();
            services.AddSingleton<Accounts>();
            services.AddSingleton<LoginLimiter>();
            services.AddSingleton<Exclusions>();
            services.AddSingleton<RuntimeMonitor>();
            services.AddSingleton<LogPipeline>();
            services.AddSingleton<DashboardEndpoint>();
            services.AddHostedService<TracerNestHostedService>();
            if (options.CaptureLogs)
                services.TryAddEnumerable(ServiceDescriptor.Singleton<ILoggerProvider, TracerNestLoggerProvider>());
            return services;
        }
    }
}

namespace Microsoft.AspNetCore.Builder
{
    /// <summary>Adds TracerNest to the request pipeline.</summary>
    public static class TracerNestApplicationBuilderExtensions
    {
        /// <summary>Records requests. Call it before the middleware and endpoints you want to observe.</summary>
        /// <param name="app">The application pipeline.</param>
        /// <returns>The same application builder.</returns>
        public static IApplicationBuilder UseTracerNest(this IApplicationBuilder app)
        {
            Require(app.ApplicationServices);
            return app.UseMiddleware<CaptureMiddleware>();
        }

        /// <summary>
        /// Serves the dashboard at <see cref="TracerNestOptions.BasePath"/>. Outside Development it returns 404 until you
        /// chain <c>RequireAuthorization</c>, set <see cref="TracerNestOptions.Authorize"/> or configure an initial admin.
        /// </summary>
        /// <param name="endpoints">The application's endpoints.</param>
        /// <returns>A builder for adding conventions such as authorization policies.</returns>
        public static IEndpointConventionBuilder MapTracerNest(this IEndpointRouteBuilder endpoints)
        {
            var options = Require(endpoints.ServiceProvider);
            var handler = endpoints.ServiceProvider.GetRequiredService<DashboardEndpoint>();
            return endpoints.Map(options.BasePath + "/{**path}", handler.HandleAsync)
                .WithDisplayName("TracerNest dashboard")
                .WithMetadata(new DashboardMarker());
        }

        private static TracerNestOptions Require(IServiceProvider services) =>
            services.GetService<TracerNestOptions>()
            ?? throw new InvalidOperationException("Call services.AddTracerNest() before using TracerNest.");
    }
}
