package com.medimg.support;

import java.lang.reflect.InvocationHandler;
import java.lang.reflect.InvocationTargetException;
import java.lang.reflect.Method;
import java.lang.reflect.Proxy;
import java.sql.Connection;
import java.util.List;
import java.util.concurrent.CopyOnWriteArrayList;

import javax.sql.DataSource;

import org.springframework.beans.factory.config.BeanPostProcessor;
import org.springframework.boot.test.context.TestConfiguration;
import org.springframework.context.annotation.Bean;

/**
 * Counts the statements the application prepares on request threads, whatever issues them (JPA, JDBC, native). It is
 * imported by {@link IntegrationTest}, so that every integration test shares one application context: a test class
 * with a configuration of its own would start a second context next to the cached one, and the two would compete for
 * the same streams and outbox rows.
 *
 * <p>The server runs requests on virtual threads named {@code tomcat-handler-*}, which tells them apart from the
 * background jobs. Nothing is recorded unless {@link #start()} was called.
 */
@TestConfiguration
public class StatementCounter {

    private static final List<String> STATEMENTS = new CopyOnWriteArrayList<>();
    private static volatile boolean counting;
    private static volatile boolean everyThread;

    /** Forgets earlier statements and starts recording. */
    public static void start() {
        STATEMENTS.clear();
        everyThread = false;
        counting = true;
    }

    /** Like {@link #start()}, but records the statements of every thread, for requests the main server does not serve. */
    public static void startOnAllThreads() {
        STATEMENTS.clear();
        everyThread = true;
        counting = true;
    }

    public static void stop() {
        counting = false;
    }

    public static List<String> statements() {
        return List.copyOf(STATEMENTS);
    }

    @Bean
    static BeanPostProcessor countingDataSourcePostProcessor() {
        return new BeanPostProcessor() {
            @Override
            public Object postProcessAfterInitialization(Object bean, String beanName) {
                if (!(bean instanceof DataSource ds) || Proxy.isProxyClass(bean.getClass())) {
                    return bean;
                }
                return Proxy.newProxyInstance(StatementCounter.class.getClassLoader(), new Class<?>[] {DataSource.class},
                        (proxy, method, args) -> {
                            Object result = invoke(ds, method, args);
                            return result instanceof Connection c ? countingConnection(c) : result;
                        });
            }
        };
    }

    private static Connection countingConnection(Connection delegate) {
        InvocationHandler handler = (proxy, method, args) -> {
            String name = method.getName();
            if (counting && (everyThread || Thread.currentThread().getName().startsWith("tomcat-handler-"))
                    && (name.equals("prepareStatement") || name.equals("prepareCall") || name.equals("createStatement"))) {
                STATEMENTS.add(name + (args != null && args.length > 0 ? " " + args[0] : ""));
            }
            return invoke(delegate, method, args);
        };
        return (Connection) Proxy.newProxyInstance(StatementCounter.class.getClassLoader(),
                new Class<?>[] {Connection.class}, handler);
    }

    private static Object invoke(Object target, Method method, Object[] args) throws Throwable {
        try {
            return method.invoke(target, args);
        } catch (InvocationTargetException e) {
            throw e.getCause();
        }
    }
}
