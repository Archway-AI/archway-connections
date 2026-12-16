import com.segment.analytics.kotlin.core.RequestFactory;
import com.segment.analytics.kotlin.core.Settings;
import com.segment.analytics.kotlin.core.Telemetry;
import com.segment.analytics.kotlin.core.compat.ConfigurationBuilder;
import com.segment.analytics.kotlin.core.compat.JavaAnalytics;
import com.segment.analytics.kotlin.core.utilities.InMemoryStorageProvider;
import kotlin.Unit;
import kotlin.coroutines.EmptyCoroutineContext;
import kotlinx.coroutines.BuildersKt;
import kotlinx.serialization.json.JsonElementKt;
import kotlinx.serialization.json.JsonObject;
import okhttp3.OkHttpClient;

import java.io.BufferedReader;
import java.io.InputStreamReader;
import java.net.Proxy;
import java.util.Map;
import java.util.concurrent.CountDownLatch;
import java.util.concurrent.LinkedBlockingQueue;
import java.util.concurrent.TimeUnit;

class KotlinCollectorProbe {
    public static void main(String[] args) throws Exception {
        String key = new BufferedReader(new InputStreamReader(System.in)).readLine();
        String host = "127.0.0.1:" + Integer.parseInt(args[0]) + "/v1";
        Telemetry.INSTANCE.setEnable(false);
        var responses = new LinkedBlockingQueue<Integer>();
        var http = new OkHttpClient.Builder().proxy(Proxy.NO_PROXY).followRedirects(false)
            .addInterceptor(chain -> {
                var request = chain.request();
                String url = request.url().toString();
                if (!url.equals("https://" + host + "/projects/" + key + "/settings") &&
                    !url.equals("https://" + host + "/b")) {
                    System.exit(1);
                }
                var local = request.url().newBuilder().scheme("http").build();
                var response = chain.proceed(request.newBuilder().url(local).build());
                if (request.method().equals("POST")) responses.add(response.code());
                return response;
            }).build();
        var config = new ConfigurationBuilder(key)
            .setApplication("collector-probe")
            .setApiHost(host)
            .setCdnHost(host)
            .setRequestFactory(new RequestFactory(http))
            .setFlushAt(1)
            .setFlushInterval(600)
            .build();
        config.setStorageProvider(new InMemoryStorageProvider());
        var settings = new Settings();
        settings.setIntegrations(new JsonObject(Map.of("Segment.io",
            new JsonObject(Map.of("apiKey", JsonElementKt.JsonPrimitive(key))))));
        config.setDefaultSettings(settings);
        var analytics = new JavaAnalytics(config);
        Runnable[] captures = {
            () -> analytics.identify("kotlin-user", Map.of("plan", "trial")),
            () -> analytics.screen("Catalog", Map.of(), "Shop"),
            () -> analytics.track("Button Clicked", Map.of("quantity", 2, "saved", true)),
            () -> analytics.group("kotlin-group", Map.of("tier", "gold")),
            () -> analytics.alias("kotlin-upgraded"),
        };
        for (var capture : captures) {
            capture.run();
            if (!Integer.valueOf(202).equals(responses.poll(5, TimeUnit.SECONDS))) {
                System.exit(2);
            }
        }
        // Reset dispatches asynchronously. Wait for the new identity in the event store.
        String original = analytics.anonymousId();
        var rotated = new CountDownLatch(1);
        BuildersKt.<Integer>runBlocking(EmptyCoroutineContext.INSTANCE,
            (scope, continuation) -> analytics.getAnalytics().subscribeToUserInfo(identity -> {
                if (identity.getUserId() == null && !identity.getAnonymousId().equals(original)) {
                    rotated.countDown();
                }
                return Unit.INSTANCE;
            }, continuation));
        analytics.reset();
        if (!rotated.await(5, TimeUnit.SECONDS)) System.exit(3);
        analytics.track("Logged Out");
        if (!Integer.valueOf(202).equals(responses.poll(5, TimeUnit.SECONDS))) System.exit(4);
        analytics.getAnalytics().shutdown(false);
        System.exit(0);
    }
}
